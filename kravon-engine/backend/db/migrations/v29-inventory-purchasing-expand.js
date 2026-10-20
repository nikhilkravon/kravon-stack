/**
 * MIGRATION — v29-inventory-purchasing-expand.js
 * EXPAND phase of the inventory purchasing + import schema.
 *
 * Compatible with the inventory code deployed today (domains/inventory/*,
 * which writes only legacy columns): every new column is nullable or has a
 * default, new composite FKs sit ALONGSIDE the existing FKs (delete behaviour
 * unchanged), and new CHECKs only encode rules the current service already
 * enforces. Proven by test/inventory/legacy-workflows.test.js.
 *
 * Tightening (NOT NULL location/currency, FIFO cost-exhaustion check, FK swap
 * to RESTRICT, unique item/vendor names) is v30-inventory-purchasing-contract.js,
 * which must not run until the application writes the new columns (I3).
 *
 * Adds:
 *   platform.currencies                 ISO 4217 minor-unit exponents
 *   inventory.import_batches / import_rows / item_aliases
 *   inventory.purchase_invoices / purchase_invoice_lines
 *   inventory.stock_levels_by_location  (view; inventory.stock_levels unchanged)
 *   items.base_unit; vendors.tax_id/tax_id_type (+ updated_at trigger)
 *   movements.location_id/occurred_at/cogs_minor/currency_code
 *   purchase_lots.location_id/invoice_line_id/currency_code/cost_minor/cost_remaining_minor
 *
 * Backfills location (only where a tenant has exactly ONE active location — else
 * aborts), occurred_at = created_at, cost pools from unit_cost_paise, cogs_minor
 * from cogs_paise, currency from settings.currency or the platform default INR.
 * No existing column, row, view or *_paise field is modified or removed.
 *
 * Single transaction, recorded inside it: either everything applies and 'v29'
 * is recorded, or nothing changes. Re-running after success is a no-op.
 * lock_timeout aborts instead of queueing behind live traffic.
 *
 * Usage:
 *   node db/migrations/v29-inventory-purchasing-expand.js --check   # preconditions only, read-only
 *   node db/migrations/v29-inventory-purchasing-expand.js
 */

'use strict';

require('dotenv').config({ path: require('path').join(__dirname, '../../.env') });

const { getClient } = require('../pool');

const CHECK_ONLY = process.argv.includes('--check');

/* ── Preconditions — each returns a list of problems (empty = pass) ──────── */

const PRECONDITIONS = [

  ['v26 and v27 are recorded', async c => {
    const r = await c.query(`SELECT version FROM platform.schema_migrations WHERE version IN ('v26', 'v27')`);
    const have = new Set(r.rows.map(x => x.version));
    return ['v26', 'v27'].filter(v => !have.has(v)).map(v => `${v} is not recorded`);
  }],

  ['every tenant with inventory rows has exactly one active location', async c => {
    const r = await c.query(
      `SELECT r.slug, (SELECT count(*) FROM tenant.locations l
                       WHERE l.tenant_id = t.tenant_id AND l.deleted_at IS NULL)::int AS n
       FROM (SELECT tenant_id FROM inventory.items
             UNION SELECT tenant_id FROM inventory.movements
             UNION SELECT tenant_id FROM inventory.purchase_lots) t
       JOIN tenant.restaurants r ON r.id = t.tenant_id`
    );
    return r.rows.filter(x => x.n !== 1)
      .map(x => `tenant '${x.slug}' has ${x.n} active locations — historical stock cannot be assigned without guessing`);
  }],

  ['tenant currencies are valid ISO 4217 codes', async c => {
    const r = await c.query(
      `SELECT slug, settings->>'currency' AS cur FROM tenant.restaurants
       WHERE settings ? 'currency' AND (settings->>'currency') !~ '^[A-Z]{3}$'`
    );
    return r.rows.map(x => `tenant '${x.slug}' has invalid currency '${x.cur}'`);
  }],

  ['existing movements satisfy the new type/sign/reference rules', async c => {
    const r = await c.query(
      `SELECT movement_type, count(*)::int AS n FROM inventory.movements
       WHERE movement_type NOT IN ('purchase','wastage','adjustment','correction','purchase_reversal')
          OR quantity = 0
          OR (movement_type = 'purchase' AND quantity < 0)
          OR (movement_type IN ('wastage','correction') AND quantity > 0)
          OR (reference_type IS NOT NULL AND reference_type NOT IN ('manual', 'purchase_invoice_line'))
       GROUP BY 1`
    );
    return r.rows.map(x => `${x.n} '${x.movement_type}' movement(s) violate the new CHECK rules`);
  }],

  ['existing lots satisfy quantity_remaining <= quantity_received', async c => {
    const r = await c.query(`SELECT count(*)::int AS n FROM inventory.purchase_lots WHERE quantity_remaining > quantity_received`);
    return r.rows[0].n ? [`${r.rows[0].n} lot(s) have more remaining than received`] : [];
  }],

];

/* ── DDL + backfill ─────────────────────────────────────────────────────── */

const TENANT_CURRENCY = `COALESCE((SELECT r.settings->>'currency' FROM tenant.restaurants r WHERE r.id = %s), 'INR')`;
const SINGLE_LOCATION = `(SELECT l.id FROM tenant.locations l WHERE l.tenant_id = %s AND l.deleted_at IS NULL)`;
const fill = (tpl, col) => tpl.replace('%s', col);

const STEPS = [

  ['lock and statement timeouts (abort rather than queue behind live traffic)',
    `SET LOCAL lock_timeout = '5s'; SET LOCAL statement_timeout = '120s'`],

  // ── 1. Currency reference ────────────────────────────────────────────────
  ['platform.currencies',
    `CREATE TABLE platform.currencies (
       code      CHAR(3)  PRIMARY KEY CHECK (code ~ '^[A-Z]{3}$'),
       exponent  SMALLINT NOT NULL CHECK (exponent IN (0, 2, 3)),
       name      TEXT     NOT NULL
     )`],
  ['platform.currencies: seed ISO 4217 exponents',
    `INSERT INTO platform.currencies (code, exponent, name) VALUES
       ('INR',2,'Indian Rupee'),('USD',2,'US Dollar'),('EUR',2,'Euro'),('GBP',2,'Pound Sterling'),
       ('AED',2,'UAE Dirham'),('SAR',2,'Saudi Riyal'),('QAR',2,'Qatari Riyal'),('SGD',2,'Singapore Dollar'),
       ('AUD',2,'Australian Dollar'),('CAD',2,'Canadian Dollar'),('NZD',2,'New Zealand Dollar'),
       ('CHF',2,'Swiss Franc'),('MYR',2,'Malaysian Ringgit'),('THB',2,'Thai Baht'),('LKR',2,'Sri Lanka Rupee'),
       ('NPR',2,'Nepalese Rupee'),('BDT',2,'Taka'),('PKR',2,'Pakistan Rupee'),('ZAR',2,'Rand'),
       ('HKD',2,'Hong Kong Dollar'),('CNY',2,'Yuan Renminbi'),('IDR',2,'Rupiah'),('PHP',2,'Philippine Peso'),
       ('MXN',2,'Mexican Peso'),('BRL',2,'Brazilian Real'),
       ('JPY',0,'Yen'),('KRW',0,'Won'),('VND',0,'Dong'),('CLP',0,'Chilean Peso'),('ISK',0,'Iceland Krona'),
       ('UGX',0,'Uganda Shilling'),
       ('KWD',3,'Kuwaiti Dinar'),('BHD',3,'Bahraini Dinar'),('OMR',3,'Rial Omani'),('JOD',3,'Jordanian Dinar'),
       ('TND',3,'Tunisian Dinar'),('LYD',3,'Libyan Dinar'),('IQD',3,'Iraqi Dinar')`],
  ['tenant currencies exist in platform.currencies (abort otherwise)',
    `DO $$ DECLARE bad TEXT; BEGIN
       SELECT string_agg(slug || '=' || (settings->>'currency'), ', ') INTO bad FROM tenant.restaurants
       WHERE settings ? 'currency' AND NOT EXISTS (SELECT 1 FROM platform.currencies c WHERE c.code = settings->>'currency');
       IF bad IS NOT NULL THEN RAISE EXCEPTION 'v29: unsupported tenant currency: %', bad; END IF;
     END $$`],

  // ── 2. Tenant-scoped unique targets for composite FKs ────────────────────
  // Plain unique indexes (SHARE lock: reads continue) rather than ADD CONSTRAINT
  // (ACCESS EXCLUSIVE) — tenant.locations is read on every request.
  ['unique (tenant_id, id) on tenant.locations',      `CREATE UNIQUE INDEX uq_locations_tenant_id     ON tenant.locations (tenant_id, id)`],
  ['unique (tenant_id, id) on inventory.items',       `CREATE UNIQUE INDEX uq_inv_items_tenant_id     ON inventory.items (tenant_id, id)`],
  ['unique (tenant_id, id) on inventory.vendors',     `CREATE UNIQUE INDEX uq_inv_vendors_tenant_id   ON inventory.vendors (tenant_id, id)`],
  ['unique (tenant_id, id) on inventory.movements',   `CREATE UNIQUE INDEX uq_inv_movements_tenant_id ON inventory.movements (tenant_id, id)`],

  // ── 3. Items + vendors ───────────────────────────────────────────────────
  ['items.base_unit (NULL = legacy free-text unit, never rescaled)',
    `ALTER TABLE inventory.items ADD COLUMN base_unit TEXT CHECK (base_unit IN ('g', 'ml', 'each'))`],
  ['vendors.tax_id / tax_id_type',
    `ALTER TABLE inventory.vendors
       ADD COLUMN tax_id      TEXT,
       ADD COLUMN tax_id_type TEXT CHECK (tax_id_type IN ('GSTIN','VAT','EIN','ABN','TRN','OTHER')),
       ADD CONSTRAINT chk_vendor_tax_id_pair CHECK ((tax_id IS NULL) = (tax_id_type IS NULL))`],
  ['vendors: updated_at trigger (v27 table predates the trigger loop)',
    `CREATE OR REPLACE TRIGGER trg_updated_at BEFORE UPDATE ON inventory.vendors
       FOR EACH ROW EXECUTE FUNCTION set_updated_at()`],

  // ── 4. Import staging ────────────────────────────────────────────────────
  ['inventory.import_batches',
    `CREATE TABLE inventory.import_batches (
       id               UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
       tenant_id        UUID        NOT NULL REFERENCES tenant.restaurants(id),
       location_id      UUID        NOT NULL,
       source           TEXT        NOT NULL CHECK (source IN ('petpooja_purchase_detail', 'generic_csv')),
       currency_code    CHAR(3)     NOT NULL REFERENCES platform.currencies(code),
       file_name        TEXT        NOT NULL,
       file_sha256      CHAR(64)    NOT NULL CHECK (file_sha256 ~ '^[0-9a-f]{64}$'),
       file_size_bytes  INTEGER     NOT NULL CHECK (file_size_bytes > 0),
       config           JSONB       NOT NULL DEFAULT '{}',
       source_meta      JSONB       NOT NULL DEFAULT '{}',
       footer           JSONB,
       status           TEXT        NOT NULL CHECK (status IN ('needs_review','ready','committed','failed','discarded')),
       row_count        INTEGER     NOT NULL DEFAULT 0 CHECK (row_count >= 0),
       summary          JSONB       NOT NULL DEFAULT '{}',
       last_error       TEXT,
       commit_attempts  INTEGER     NOT NULL DEFAULT 0 CHECK (commit_attempts >= 0),
       created_by       UUID,
       committed_by     UUID,
       committed_at     TIMESTAMPTZ,
       discarded_by     UUID,
       discarded_at     TIMESTAMPTZ,
       created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
       updated_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
       CONSTRAINT uq_inv_batches_tenant_id UNIQUE (tenant_id, id),
       CONSTRAINT fk_inv_batches_location  FOREIGN KEY (tenant_id, location_id) REFERENCES tenant.locations (tenant_id, id),
       CONSTRAINT chk_batch_committed CHECK ((status = 'committed') = (committed_at IS NOT NULL)),
       CONSTRAINT chk_batch_discarded CHECK ((status = 'discarded') = (discarded_at IS NOT NULL))
     )`],
  ['import_batches: one active batch per file per tenant',
    `CREATE UNIQUE INDEX uq_inv_batches_file ON inventory.import_batches (tenant_id, source, file_sha256)
       WHERE status NOT IN ('discarded', 'failed')`],
  ['import_batches: tenant index',
    `CREATE INDEX idx_inv_batches_tenant ON inventory.import_batches (tenant_id, created_at DESC)`],
  ['import_batches: updated_at trigger',
    `CREATE TRIGGER trg_updated_at BEFORE UPDATE ON inventory.import_batches FOR EACH ROW EXECUTE FUNCTION set_updated_at()`],

  ['inventory.import_rows',
    `CREATE TABLE inventory.import_rows (
       id               UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
       tenant_id        UUID        NOT NULL,
       batch_id         UUID        NOT NULL,
       row_number       INTEGER     NOT NULL CHECK (row_number > 0),
       raw              JSONB       NOT NULL,
       row_kind         TEXT        NOT NULL CHECK (row_kind IN ('item','charge','tax','ignored')),
       status           TEXT        NOT NULL CHECK (status IN
                          ('ok','warning','unmapped_item','unmapped_unit','invalid','duplicate','conflict','excluded')),
       messages         JSONB       NOT NULL DEFAULT '[]',
       parsed           JSONB       NOT NULL DEFAULT '{}',
       invoice_key      TEXT,
       alias_id         UUID,
       invoice_line_id  UUID,
       excluded_by      UUID,
       excluded_reason  TEXT,
       created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
       updated_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
       CONSTRAINT uq_inv_import_rows_tenant_id UNIQUE (tenant_id, id),
       CONSTRAINT uq_inv_import_rows_number    UNIQUE (batch_id, row_number),
       CONSTRAINT fk_inv_import_rows_batch FOREIGN KEY (tenant_id, batch_id)
         REFERENCES inventory.import_batches (tenant_id, id) ON DELETE CASCADE,
       CONSTRAINT chk_import_row_excluded CHECK ((status = 'excluded') = (excluded_reason IS NOT NULL))
     )`],
  ['import_rows: batch/status index',
    `CREATE INDEX idx_inv_import_rows_batch_status ON inventory.import_rows (tenant_id, batch_id, status)`],
  ['import_rows: updated_at trigger',
    `CREATE TRIGGER trg_updated_at BEFORE UPDATE ON inventory.import_rows FOR EACH ROW EXECUTE FUNCTION set_updated_at()`],

  // ── 5. Item aliases ──────────────────────────────────────────────────────
  ['inventory.item_aliases',
    `CREATE TABLE inventory.item_aliases (
       id                        UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
       tenant_id                 UUID        NOT NULL REFERENCES tenant.restaurants(id),
       source                    TEXT        NOT NULL CHECK (source IN ('petpooja_purchase_detail', 'generic_csv')),
       source_name               TEXT        NOT NULL,
       source_name_key           TEXT        NOT NULL,
       source_unit               TEXT        NOT NULL,
       source_unit_key           TEXT        NOT NULL,
       target                    TEXT        NOT NULL CHECK (target IN ('item', 'non_stock')),
       inventory_item_id         UUID,
       base_qty_per_source_unit  NUMERIC(30,12) CHECK (base_qty_per_source_unit > 0),
       conversion                JSONB       NOT NULL DEFAULT '{}',
       created_by                UUID,
       updated_by                UUID,
       deleted_at                TIMESTAMPTZ,
       created_at                TIMESTAMPTZ NOT NULL DEFAULT NOW(),
       updated_at                TIMESTAMPTZ NOT NULL DEFAULT NOW(),
       CONSTRAINT uq_inv_aliases_tenant_id UNIQUE (tenant_id, id),
       CONSTRAINT fk_inv_aliases_item FOREIGN KEY (tenant_id, inventory_item_id) REFERENCES inventory.items (tenant_id, id),
       CONSTRAINT chk_alias_target CHECK (
         (target = 'item'      AND inventory_item_id IS NOT NULL AND base_qty_per_source_unit IS NOT NULL) OR
         (target = 'non_stock' AND inventory_item_id IS NULL     AND base_qty_per_source_unit IS NULL))
     )`],
  ['item_aliases: one live alias per (source, name, unit)',
    `CREATE UNIQUE INDEX uq_inv_aliases_key ON inventory.item_aliases (tenant_id, source, source_name_key, source_unit_key)
       WHERE deleted_at IS NULL`],
  ['item_aliases: updated_at trigger',
    `CREATE TRIGGER trg_updated_at BEFORE UPDATE ON inventory.item_aliases FOR EACH ROW EXECUTE FUNCTION set_updated_at()`],
  ['import_rows → item_aliases FK',
    `ALTER TABLE inventory.import_rows ADD CONSTRAINT fk_inv_import_rows_alias
       FOREIGN KEY (tenant_id, alias_id) REFERENCES inventory.item_aliases (tenant_id, id)`],

  // ── 6. Purchase invoices + lines ─────────────────────────────────────────
  ['inventory.purchase_invoices',
    `CREATE TABLE inventory.purchase_invoices (
       id                     UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
       tenant_id              UUID        NOT NULL REFERENCES tenant.restaurants(id),
       location_id            UUID        NOT NULL,
       vendor_id              UUID        NOT NULL,
       import_batch_id        UUID,
       source                 TEXT        NOT NULL CHECK (source IN ('petpooja_purchase_detail', 'generic_csv', 'manual')),
       invoice_number         TEXT        NOT NULL,
       invoice_number_key     TEXT        NOT NULL,
       invoice_date           DATE        NOT NULL,
       received_date          DATE        NOT NULL,
       external_ref           TEXT,
       external_ref_key       TEXT        NOT NULL DEFAULT '',
       override_seq           SMALLINT    NOT NULL DEFAULT 0 CHECK (override_seq >= 0),
       override_reason        TEXT,
       currency_code          CHAR(3)     NOT NULL REFERENCES platform.currencies(code),
       gross_minor            BIGINT      NOT NULL,
       discount_minor         BIGINT      NOT NULL,
       net_minor              BIGINT      NOT NULL,
       tax_minor              BIGINT      NOT NULL,
       recoverable_tax_minor  BIGINT      NOT NULL,
       rounding_minor         BIGINT      NOT NULL,
       total_minor            BIGINT      NOT NULL,
       source_total_minor     BIGINT      NOT NULL,
       content_hash           CHAR(64)    NOT NULL CHECK (content_hash ~ '^[0-9a-f]{64}$'),
       status                 TEXT        NOT NULL DEFAULT 'posted' CHECK (status IN ('posted', 'voided')),
       voided_at              TIMESTAMPTZ,
       voided_by              UUID,
       void_reason            TEXT,
       metadata               JSONB       NOT NULL DEFAULT '{}',
       created_by             UUID,
       created_at             TIMESTAMPTZ NOT NULL DEFAULT NOW(),
       updated_at             TIMESTAMPTZ NOT NULL DEFAULT NOW(),
       CONSTRAINT uq_inv_invoices_tenant_id UNIQUE (tenant_id, id),
       CONSTRAINT fk_inv_invoices_location FOREIGN KEY (tenant_id, location_id) REFERENCES tenant.locations (tenant_id, id),
       CONSTRAINT fk_inv_invoices_vendor   FOREIGN KEY (tenant_id, vendor_id)   REFERENCES inventory.vendors (tenant_id, id),
       CONSTRAINT fk_inv_invoices_batch    FOREIGN KEY (tenant_id, import_batch_id) REFERENCES inventory.import_batches (tenant_id, id),
       CONSTRAINT chk_invoice_net      CHECK (net_minor = gross_minor - discount_minor),
       CONSTRAINT chk_invoice_total    CHECK (total_minor = net_minor + tax_minor + rounding_minor),
       CONSTRAINT chk_invoice_source   CHECK (total_minor = source_total_minor),
       CONSTRAINT chk_invoice_recov    CHECK (recoverable_tax_minor BETWEEN LEAST(0, tax_minor) AND GREATEST(0, tax_minor)),
       CONSTRAINT chk_invoice_override CHECK (override_seq = 0 OR override_reason IS NOT NULL),
       CONSTRAINT chk_invoice_void     CHECK ((status = 'voided') = (voided_at IS NOT NULL AND void_reason IS NOT NULL)),
       CONSTRAINT chk_invoice_import   CHECK ((source = 'manual') = (import_batch_id IS NULL))
     )`],
  ['purchase_invoices: business identity among posted invoices',
    `CREATE UNIQUE INDEX uq_inv_invoices_business_key ON inventory.purchase_invoices
       (tenant_id, location_id, vendor_id, invoice_number_key, invoice_date, external_ref_key, override_seq)
       WHERE status = 'posted'`],
  ['purchase_invoices: reporting indexes',
    `CREATE INDEX idx_inv_invoices_tenant_date ON inventory.purchase_invoices (tenant_id, location_id, invoice_date DESC);
     CREATE INDEX idx_inv_invoices_vendor      ON inventory.purchase_invoices (tenant_id, vendor_id, invoice_date DESC)`],
  ['purchase_invoices: updated_at trigger',
    `CREATE TRIGGER trg_updated_at BEFORE UPDATE ON inventory.purchase_invoices FOR EACH ROW EXECUTE FUNCTION set_updated_at()`],

  ['inventory.purchase_invoice_lines',
    `CREATE TABLE inventory.purchase_invoice_lines (
       id                     UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
       tenant_id              UUID        NOT NULL,
       invoice_id             UUID        NOT NULL,
       line_no                INTEGER     NOT NULL CHECK (line_no > 0),
       line_kind              TEXT        NOT NULL CHECK (line_kind IN ('item', 'charge', 'tax')),
       import_row_id          UUID,
       description            TEXT        NOT NULL,
       charge_code            TEXT        CHECK (charge_code IN ('round_off','fee','freight','service','other')),
       charge_treatment       TEXT        CHECK (charge_treatment IN ('expensed')),
       alias_id               UUID,
       inventory_item_id      UUID,
       is_stock               BOOLEAN     NOT NULL,
       is_free                BOOLEAN     NOT NULL DEFAULT FALSE,
       category               TEXT,
       super_category         TEXT,
       source_quantity        NUMERIC(18,6),
       source_unit            TEXT,
       source_unit_price      NUMERIC(20,6),
       base_unit              TEXT        CHECK (base_unit IN ('g', 'ml', 'each')),
       conversion_factor      NUMERIC(30,12),
       base_quantity          NUMERIC(12,3),
       gross_minor            BIGINT      NOT NULL DEFAULT 0,
       discount_minor         BIGINT      NOT NULL DEFAULT 0,
       net_minor              BIGINT      NOT NULL DEFAULT 0,
       tax_lines              JSONB       NOT NULL DEFAULT '[]',
       tax_minor              BIGINT      NOT NULL DEFAULT 0,
       recoverable_tax_minor  BIGINT      NOT NULL DEFAULT 0,
       rounding_minor         BIGINT      NOT NULL DEFAULT 0,
       total_minor            BIGINT      NOT NULL,
       cost_minor             BIGINT      NOT NULL,
       created_at             TIMESTAMPTZ NOT NULL DEFAULT NOW(),
       CONSTRAINT uq_inv_lines_tenant_id UNIQUE (tenant_id, id),
       CONSTRAINT uq_inv_lines_no        UNIQUE (invoice_id, line_no),
       CONSTRAINT fk_inv_lines_invoice   FOREIGN KEY (tenant_id, invoice_id)        REFERENCES inventory.purchase_invoices (tenant_id, id),
       CONSTRAINT fk_inv_lines_row       FOREIGN KEY (tenant_id, import_row_id)     REFERENCES inventory.import_rows (tenant_id, id),
       CONSTRAINT fk_inv_lines_alias     FOREIGN KEY (tenant_id, alias_id)          REFERENCES inventory.item_aliases (tenant_id, id),
       CONSTRAINT fk_inv_lines_item      FOREIGN KEY (tenant_id, inventory_item_id) REFERENCES inventory.items (tenant_id, id),
       CONSTRAINT chk_line_net   CHECK (net_minor = gross_minor - discount_minor),
       CONSTRAINT chk_line_total CHECK (total_minor = net_minor + tax_minor + rounding_minor),
       CONSTRAINT chk_line_cost  CHECK (cost_minor = net_minor + (tax_minor - recoverable_tax_minor) + rounding_minor),
       CONSTRAINT chk_line_recov CHECK (recoverable_tax_minor BETWEEN LEAST(0, tax_minor) AND GREATEST(0, tax_minor)),
       CONSTRAINT chk_line_taxjs CHECK (jsonb_typeof(tax_lines) = 'array'),
       CONSTRAINT chk_line_kind CHECK (
         (line_kind = 'item'   AND source_quantity > 0 AND source_unit IS NOT NULL
                               AND charge_code IS NULL AND charge_treatment IS NULL) OR
         (line_kind = 'charge' AND NOT is_stock AND source_quantity IS NULL
                               AND charge_code IS NOT NULL AND charge_treatment IS NOT NULL) OR
         (line_kind = 'tax'    AND NOT is_stock AND source_quantity IS NULL AND charge_code IS NULL
                               AND charge_treatment IS NULL AND net_minor = 0)),
       CONSTRAINT chk_line_stock CHECK (
         (is_stock     AND line_kind = 'item' AND inventory_item_id IS NOT NULL AND base_unit IS NOT NULL
                       AND conversion_factor > 0 AND base_quantity > 0) OR
         (NOT is_stock AND inventory_item_id IS NULL AND base_quantity IS NULL))
     )`],
  ['purchase_invoice_lines: item index',
    `CREATE INDEX idx_inv_lines_item ON inventory.purchase_invoice_lines (tenant_id, inventory_item_id) WHERE inventory_item_id IS NOT NULL`],
  ['import_rows → purchase_invoice_lines FK',
    `ALTER TABLE inventory.import_rows ADD CONSTRAINT fk_inv_import_rows_line
       FOREIGN KEY (tenant_id, invoice_line_id) REFERENCES inventory.purchase_invoice_lines (tenant_id, id)`],

  // ── 7. Movements (existing table; additive only) ─────────────────────────
  ['movements: new columns (location nullable until v30; occurred_at defaults like created_at)',
    `ALTER TABLE inventory.movements
       ADD COLUMN location_id   UUID,
       ADD COLUMN occurred_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
       ADD COLUMN cogs_minor    BIGINT,
       ADD COLUMN currency_code CHAR(3) REFERENCES platform.currencies(code)`],
  ['movements: backfill location, occurred_at, cogs_minor, currency',
    `UPDATE inventory.movements m SET
       location_id   = ${fill(SINGLE_LOCATION, 'm.tenant_id')},
       occurred_at   = m.created_at,
       cogs_minor    = m.cogs_paise,
       currency_code = CASE WHEN m.cogs_paise IS NOT NULL THEN ${fill(TENANT_CURRENCY, 'm.tenant_id')} END`],
  ['movements: tenant-scoped FKs (alongside the existing item FK — delete behaviour unchanged)',
    `ALTER TABLE inventory.movements
       ADD CONSTRAINT fk_inv_movements_item_tenant FOREIGN KEY (tenant_id, inventory_item_id) REFERENCES inventory.items (tenant_id, id),
       ADD CONSTRAINT fk_inv_movements_location    FOREIGN KEY (tenant_id, location_id)       REFERENCES tenant.locations (tenant_id, id)`],
  ['movements: type / sign / reference / currency rules',
    `ALTER TABLE inventory.movements
       ADD CONSTRAINT chk_movement_type CHECK (movement_type IN ('purchase','wastage','adjustment','correction','purchase_reversal')),
       ADD CONSTRAINT chk_movement_sign CHECK (
         quantity <> 0 AND
         (movement_type <> 'purchase' OR quantity > 0) AND
         (movement_type NOT IN ('wastage','correction','purchase_reversal') OR quantity < 0)),
       ADD CONSTRAINT chk_movement_ref CHECK (
         (reference_type IS NULL OR reference_type IN ('manual', 'purchase_invoice_line')) AND
         (reference_type <> 'purchase_invoice_line' OR (reference_id IS NOT NULL AND movement_type IN ('purchase','purchase_reversal'))) AND
         (movement_type  <> 'purchase_reversal'     OR reference_type = 'purchase_invoice_line')),
       ADD CONSTRAINT chk_movement_cogs_ccy CHECK (cogs_minor IS NULL OR currency_code IS NOT NULL)`],
  ['movements: posting idempotency — a document line posts at most one purchase and one reversal',
    `CREATE UNIQUE INDEX uq_inv_movements_line_posting ON inventory.movements (reference_id, movement_type)
       WHERE reference_type = 'purchase_invoice_line'`],
  ['movements: stock-as-of index',
    `CREATE INDEX idx_inv_movements_asof ON inventory.movements (tenant_id, location_id, inventory_item_id, occurred_at)`],
  ['movements: deprecate cogs_paise',
    `COMMENT ON COLUMN inventory.movements.cogs_paise IS
       'DEPRECATED (v29): superseded by cogs_minor + currency_code. Still written by the pre-I3 inventory code.'`],

  // ── 8. Purchase lots (existing table; additive only) ─────────────────────
  ['purchase_lots: new columns (nullable until v30)',
    `ALTER TABLE inventory.purchase_lots
       ADD COLUMN location_id          UUID,
       ADD COLUMN invoice_line_id      UUID,
       ADD COLUMN currency_code        CHAR(3) REFERENCES platform.currencies(code),
       ADD COLUMN cost_minor           BIGINT,
       ADD COLUMN cost_remaining_minor BIGINT`],
  ['purchase_lots: backfill location, currency, cost pools',
    `UPDATE inventory.purchase_lots p SET
       location_id          = COALESCE((SELECT m.location_id FROM inventory.movements m WHERE m.id = p.movement_id),
                                       ${fill(SINGLE_LOCATION, 'p.tenant_id')}),
       currency_code        = ${fill(TENANT_CURRENCY, 'p.tenant_id')},
       cost_minor           = CASE WHEN p.unit_cost_paise IS NULL THEN NULL
                                   ELSE round(p.unit_cost_paise * p.quantity_received) END,
       cost_remaining_minor = CASE WHEN p.unit_cost_paise IS NULL THEN NULL
                                   WHEN p.quantity_remaining = 0 THEN 0
                                   ELSE round(p.unit_cost_paise * p.quantity_remaining) END`],
  ['purchase_lots: tenant-scoped FKs (alongside existing FKs — delete behaviour unchanged)',
    `ALTER TABLE inventory.purchase_lots
       ADD CONSTRAINT fk_inv_lots_item_tenant     FOREIGN KEY (tenant_id, inventory_item_id) REFERENCES inventory.items (tenant_id, id),
       ADD CONSTRAINT fk_inv_lots_vendor_tenant   FOREIGN KEY (tenant_id, vendor_id)         REFERENCES inventory.vendors (tenant_id, id),
       ADD CONSTRAINT fk_inv_lots_movement_tenant FOREIGN KEY (tenant_id, movement_id)       REFERENCES inventory.movements (tenant_id, id),
       ADD CONSTRAINT fk_inv_lots_location        FOREIGN KEY (tenant_id, location_id)       REFERENCES tenant.locations (tenant_id, id),
       ADD CONSTRAINT fk_inv_lots_line            FOREIGN KEY (tenant_id, invoice_line_id)   REFERENCES inventory.purchase_invoice_lines (tenant_id, id)`],
  ['purchase_lots: quantity / cost-pool rules the current FIFO code already honours',
    `ALTER TABLE inventory.purchase_lots
       ADD CONSTRAINT chk_lot_remaining  CHECK (quantity_remaining <= quantity_received),
       ADD CONSTRAINT chk_lot_cost_pair  CHECK ((cost_minor IS NULL) = (cost_remaining_minor IS NULL)),
       ADD CONSTRAINT chk_lot_cost_range CHECK (cost_minor IS NULL OR (cost_minor >= 0 AND cost_remaining_minor BETWEEN 0 AND cost_minor))`],
  ['purchase_lots: one lot per document line',
    `CREATE UNIQUE INDEX uq_inv_lots_line ON inventory.purchase_lots (invoice_line_id) WHERE invoice_line_id IS NOT NULL`],
  ['purchase_lots: per-outlet FIFO index (existing per-item FIFO index kept for current code)',
    `CREATE INDEX idx_inv_lots_fifo ON inventory.purchase_lots (tenant_id, location_id, inventory_item_id, received_at, created_at)
       WHERE quantity_remaining > 0`],
  ['purchase_lots: deprecate unit_cost_paise',
    `COMMENT ON COLUMN inventory.purchase_lots.unit_cost_paise IS
       'DEPRECATED (v29): superseded by cost_minor / cost_remaining_minor + currency_code. Still written by the pre-I3 inventory code.'`],

  // ── 9. Per-outlet stock view (inventory.stock_levels is left exactly as is) ─
  ['inventory.stock_levels_by_location',
    `CREATE VIEW inventory.stock_levels_by_location AS
     SELECT i.id AS inventory_item_id, i.tenant_id, m.location_id, i.name, i.base_unit, i.unit,
            COALESCE(SUM(m.quantity), 0) AS current_stock,
            MAX(m.occurred_at)           AS last_movement_at
     FROM inventory.items i
     JOIN inventory.movements m ON m.inventory_item_id = i.id AND m.tenant_id = i.tenant_id
     WHERE i.deleted_at IS NULL
     GROUP BY i.id, i.tenant_id, m.location_id, i.name, i.base_unit, i.unit`],

  ['record v29',
    `INSERT INTO platform.schema_migrations (version, name) VALUES ('v29', 'inventory-purchasing-expand')`],
];

(async () => {
  console.log(`Running V29 migration (inventory purchasing — expand)${CHECK_ONLY ? ' — CHECK ONLY, no writes' : ''}...\n`);

  const client = await getClient();
  let failed = false;

  try {
    await client.query(CHECK_ONLY ? 'BEGIN READ ONLY' : 'BEGIN');

    const done = await client.query(`SELECT 1 FROM platform.schema_migrations WHERE version = 'v29'`);
    if (done.rows.length) {
      await client.query('ROLLBACK');
      console.log('  v29 is already recorded — nothing to do.');
      client.release();
      process.exit(0);
    }

    for (const [label, fn] of PRECONDITIONS) {
      const problems = await fn(client);
      if (problems.length) {
        failed = true;
        console.error(`  ✗ precondition: ${label}`);
        for (const p of problems) console.error(`      - ${p}`);
      } else {
        console.log(`  ✓ precondition: ${label}`);
      }
    }

    if (failed || CHECK_ONLY) {
      await client.query('ROLLBACK');
      console.log(failed ? '\nV29 preconditions FAILED — nothing changed.' : '\nPreconditions passed. Check-only mode — nothing changed.');
      client.release();
      process.exit(failed ? 1 : 0);
    }

    for (const [label, sql] of STEPS) {
      try {
        await client.query(sql);
        console.log(`  ✓ ${label}`);
      } catch (err) {
        console.error(`  ✗ ${label}`);
        console.error(`    ${err.message}`);
        throw err;
      }
    }

    await client.query('COMMIT');
    console.log('\n  ✓ All steps applied and v29 recorded.');

  } catch (err) {
    await client.query('ROLLBACK');
    console.error('\nV29 migration FAILED — rolled back, nothing changed.');
    console.error(err.message);
    client.release();
    process.exit(1);
  }

  client.release();
  console.log('\nV29 complete.');
  process.exit(0);
})();
