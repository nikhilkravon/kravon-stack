/**
 * MIGRATION — v30-inventory-purchasing-contract.js
 * CONTRACT phase. DO NOT RUN until the I3 inventory code (which writes
 * location_id, currency_code, cost_minor/cost_remaining_minor, cogs_minor) is
 * deployed. The pre-I3 code cannot write to the tables after this migration —
 * test/inventory/legacy-workflows.test.js proves it. Requires --confirm-app-ready.
 *
 * 1. Re-backfills rows written by pre-I3 code during the expand window
 *    (same single-location rule as v29; aborts on ambiguity).
 * 2. location_id NOT NULL (movements, lots); lots.currency_code NOT NULL.
 * 3. FIFO cost-exhaustion check (a fully consumed lot holds no cost).
 * 4. Drops the legacy single-column FKs (CASCADE / SET NULL). The tenant-scoped
 *    FKs added in v29 remain: hard-deleting an item, vendor, movement or
 *    location with history is now refused instead of cascading.
 * 5. Unique live item / vendor names per tenant (case- and whitespace-insensitive).
 *
 * Single transaction, recorded inside it. Forward-only: there is no automatic
 * down migration — recovery is restore-from-backup or a corrective migration.
 *
 * Usage: node db/migrations/v30-inventory-purchasing-contract.js [--check] --confirm-app-ready
 */

'use strict';

require('dotenv').config({ path: require('path').join(__dirname, '../../.env') });

const { getClient } = require('../pool');

const CHECK_ONLY = process.argv.includes('--check');
const CONFIRMED  = process.argv.includes('--confirm-app-ready');

const NAME_KEY = `lower(regexp_replace(btrim(name), '\\s+', ' ', 'g'))`;
const SINGLE_LOCATION = t => `(SELECT l.id FROM tenant.locations l WHERE l.tenant_id = ${t} AND l.deleted_at IS NULL)`;
const TENANT_CURRENCY = t => `COALESCE((SELECT r.settings->>'currency' FROM tenant.restaurants r WHERE r.id = ${t}), 'INR')`;

const PRECONDITIONS = [

  ['v29 is recorded', async c => {
    const r = await c.query(`SELECT 1 FROM platform.schema_migrations WHERE version = 'v29'`);
    return r.rows.length ? [] : ['v29 is not recorded — run v29-inventory-purchasing-expand.js first'];
  }],

  ['rows without a location belong to tenants with exactly one active location', async c => {
    const r = await c.query(
      `SELECT r.slug, (SELECT count(*) FROM tenant.locations l WHERE l.tenant_id = t.tenant_id AND l.deleted_at IS NULL)::int AS n
       FROM (SELECT tenant_id FROM inventory.movements WHERE location_id IS NULL
             UNION SELECT tenant_id FROM inventory.purchase_lots WHERE location_id IS NULL) t
       JOIN tenant.restaurants r ON r.id = t.tenant_id`
    );
    return r.rows.filter(x => x.n !== 1).map(x => `tenant '${x.slug}' has ${x.n} active locations and un-located stock rows`);
  }],

  ['no duplicate live item names per tenant', async c => {
    const r = await c.query(
      `SELECT r.slug, ${NAME_KEY.replace('name', 'i.name')} AS k, count(*)::int AS n FROM inventory.items i
       JOIN tenant.restaurants r ON r.id = i.tenant_id WHERE i.deleted_at IS NULL GROUP BY 1, 2 HAVING count(*) > 1`
    );
    return r.rows.map(x => `tenant '${x.slug}' has ${x.n} live items named '${x.k}'`);
  }],

  ['no duplicate live vendor names per tenant', async c => {
    const r = await c.query(
      `SELECT r.slug, ${NAME_KEY.replace('name', 'v.name')} AS k, count(*)::int AS n FROM inventory.vendors v
       JOIN tenant.restaurants r ON r.id = v.tenant_id WHERE v.deleted_at IS NULL GROUP BY 1, 2 HAVING count(*) > 1`
    );
    return r.rows.map(x => `tenant '${x.slug}' has ${x.n} live vendors named '${x.k}'`);
  }],

];

const STEPS = [
  ['lock and statement timeouts', `SET LOCAL lock_timeout = '5s'; SET LOCAL statement_timeout = '120s'`],

  ['re-backfill movements written during the expand window',
    `UPDATE inventory.movements m SET
       location_id   = COALESCE(m.location_id, ${SINGLE_LOCATION('m.tenant_id')}),
       cogs_minor    = COALESCE(m.cogs_minor, m.cogs_paise),
       currency_code = CASE WHEN COALESCE(m.cogs_minor, m.cogs_paise) IS NOT NULL
                            THEN COALESCE(m.currency_code, ${TENANT_CURRENCY('m.tenant_id')}) END
     WHERE m.location_id IS NULL OR (m.cogs_minor IS NULL AND m.cogs_paise IS NOT NULL)`],

  // Legacy lots (no document line, per-unit paise cost) keep per-unit semantics:
  // pool = round(unit cost × quantity). Recomputing remaining cost from the legacy
  // unit cost corrects lots the pre-I3 code consumed without updating the pool.
  ['re-backfill lots written or consumed during the expand window',
    `UPDATE inventory.purchase_lots p SET
       location_id          = COALESCE(p.location_id,
                                (SELECT m.location_id FROM inventory.movements m WHERE m.id = p.movement_id),
                                ${SINGLE_LOCATION('p.tenant_id')}),
       currency_code        = COALESCE(p.currency_code, ${TENANT_CURRENCY('p.tenant_id')}),
       cost_minor           = CASE WHEN p.unit_cost_paise IS NULL THEN p.cost_minor
                                   ELSE round(p.unit_cost_paise * p.quantity_received) END,
       cost_remaining_minor = CASE WHEN p.unit_cost_paise IS NULL THEN p.cost_remaining_minor
                                   WHEN p.quantity_remaining = 0 THEN 0
                                   ELSE round(p.unit_cost_paise * p.quantity_remaining) END
     WHERE p.invoice_line_id IS NULL AND (p.location_id IS NULL OR p.currency_code IS NULL OR p.unit_cost_paise IS NOT NULL)`],

  ['NOT NULL: movements.location_id, purchase_lots.location_id, purchase_lots.currency_code',
    `ALTER TABLE inventory.movements     ALTER COLUMN location_id   SET NOT NULL;
     ALTER TABLE inventory.purchase_lots ALTER COLUMN location_id   SET NOT NULL;
     ALTER TABLE inventory.purchase_lots ALTER COLUMN currency_code SET NOT NULL`],

  ['FIFO cost exhaustion: a fully consumed lot holds no remaining cost',
    `ALTER TABLE inventory.purchase_lots ADD CONSTRAINT chk_lot_cost_exhaust
       CHECK (cost_minor IS NULL OR quantity_remaining > 0 OR cost_remaining_minor = 0)`],

  ['drop legacy single-column FKs (tenant-scoped FKs from v29 remain; deletes now RESTRICT)',
    `ALTER TABLE inventory.movements     DROP CONSTRAINT movements_inventory_item_id_fkey;
     ALTER TABLE inventory.purchase_lots DROP CONSTRAINT purchase_lots_inventory_item_id_fkey,
                                         DROP CONSTRAINT purchase_lots_vendor_id_fkey,
                                         DROP CONSTRAINT purchase_lots_movement_id_fkey`],

  ['unique live item names per tenant',
    `CREATE UNIQUE INDEX uq_inv_items_tenant_name ON inventory.items (tenant_id, ${NAME_KEY}) WHERE deleted_at IS NULL`],
  ['unique live vendor names and tax ids per tenant',
    `CREATE UNIQUE INDEX uq_inv_vendors_tenant_name  ON inventory.vendors (tenant_id, ${NAME_KEY}) WHERE deleted_at IS NULL;
     CREATE UNIQUE INDEX uq_inv_vendors_tenant_taxid ON inventory.vendors (tenant_id, tax_id_type, upper(tax_id))
       WHERE tax_id IS NOT NULL AND deleted_at IS NULL`],

  ['record v30', `INSERT INTO platform.schema_migrations (version, name) VALUES ('v30', 'inventory-purchasing-contract')`],
];

(async () => {
  console.log(`Running V30 migration (inventory purchasing — contract)${CHECK_ONLY ? ' — CHECK ONLY, no writes' : ''}...\n`);

  if (!CONFIRMED) {
    console.error('  ✗ Refusing to run without --confirm-app-ready.');
    console.error('    v30 makes the pre-I3 inventory code unable to write. Deploy the I3 application first.');
    process.exit(1);
  }

  const client = await getClient();
  let failed = false;

  try {
    await client.query(CHECK_ONLY ? 'BEGIN READ ONLY' : 'BEGIN');

    const done = await client.query(`SELECT 1 FROM platform.schema_migrations WHERE version = 'v30'`);
    if (done.rows.length) {
      await client.query('ROLLBACK');
      console.log('  v30 is already recorded — nothing to do.');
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
      console.log(failed ? '\nV30 preconditions FAILED — nothing changed.' : '\nPreconditions passed. Check-only mode — nothing changed.');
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
    console.log('\n  ✓ All steps applied and v30 recorded.');

  } catch (err) {
    await client.query('ROLLBACK');
    console.error('\nV30 migration FAILED — rolled back, nothing changed.');
    console.error(err.message);
    client.release();
    process.exit(1);
  }

  client.release();
  console.log('\nV30 complete.');
  process.exit(0);
})();
