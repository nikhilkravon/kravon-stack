/**
 * ROLLBACK — v29-inventory-purchasing-expand.down.js
 * Reverses v29 exactly: the schema returns to its pre-v29 catalog and every
 * pre-existing row and column is untouched (v29 only ADDED columns; the values
 * it backfilled are derived copies of legacy columns, so dropping them loses
 * nothing that existed before).
 *
 * Refuses to run if:
 *   - v30 is recorded (v30 is forward-only — restore from backup instead), or
 *   - any v29 feature data exists (invoices, lines, imports, aliases, posted
 *     invoice movements, currency-coded lots written by new code). Rolling back
 *     would destroy it.
 *
 * Single transaction; the 'v29' record is removed inside it.
 *
 * Usage:
 *   node db/migrations/rollback/v29-inventory-purchasing-expand.down.js --check
 *   node db/migrations/rollback/v29-inventory-purchasing-expand.down.js
 */

'use strict';

require('dotenv').config({ path: require('path').join(__dirname, '../../../.env') });

const { getClient } = require('../../pool');

const CHECK_ONLY = process.argv.includes('--check');

const PRECONDITIONS = [
  ['v29 is recorded and v30 is not', async c => {
    const r = await c.query(`SELECT version FROM platform.schema_migrations WHERE version IN ('v29', 'v30')`);
    const v = new Set(r.rows.map(x => x.version));
    const p = [];
    if (!v.has('v29')) p.push('v29 is not recorded — nothing to roll back');
    if (v.has('v30'))  p.push('v30 is recorded — v30 is forward-only; restore from backup instead');
    return p;
  }],
  ['no v29 feature data would be destroyed', async c => {
    const r = await c.query(`
      SELECT 'import_batches' AS t, count(*)::int AS n FROM inventory.import_batches UNION ALL
      SELECT 'item_aliases', count(*)::int FROM inventory.item_aliases UNION ALL
      SELECT 'purchase_invoices', count(*)::int FROM inventory.purchase_invoices UNION ALL
      SELECT 'purchase_invoice_lines', count(*)::int FROM inventory.purchase_invoice_lines UNION ALL
      SELECT 'invoice-posted movements', count(*)::int FROM inventory.movements WHERE reference_type = 'purchase_invoice_line' UNION ALL
      SELECT 'invoice lots', count(*)::int FROM inventory.purchase_lots WHERE invoice_line_id IS NOT NULL UNION ALL
      SELECT 'items with base_unit', count(*)::int FROM inventory.items WHERE base_unit IS NOT NULL UNION ALL
      SELECT 'vendors with tax_id', count(*)::int FROM inventory.vendors WHERE tax_id IS NOT NULL UNION ALL
      SELECT 'movements with cogs_minor but no cogs_paise', count(*)::int FROM inventory.movements WHERE cogs_minor IS NOT NULL AND cogs_paise IS NULL UNION ALL
      SELECT 'lots with cost_minor but no unit_cost_paise', count(*)::int FROM inventory.purchase_lots WHERE cost_minor IS NOT NULL AND unit_cost_paise IS NULL UNION ALL
      SELECT 'located movements in multi-outlet tenants', count(*)::int FROM inventory.movements m
        WHERE m.location_id IS NOT NULL
          AND (SELECT count(*) FROM tenant.locations l WHERE l.tenant_id = m.tenant_id AND l.deleted_at IS NULL) <> 1`);
    return r.rows.filter(x => x.n > 0).map(x => `${x.n} row(s) in ${x.t}`);
  }],
];

const STEPS = [
  ['lock and statement timeouts', `SET LOCAL lock_timeout = '5s'; SET LOCAL statement_timeout = '120s'`],
  ['drop stock_levels_by_location', `DROP VIEW inventory.stock_levels_by_location`],

  ['purchase_lots: drop v29 constraints, indexes, columns',
    `DROP INDEX inventory.idx_inv_lots_fifo;
     DROP INDEX inventory.uq_inv_lots_line;
     ALTER TABLE inventory.purchase_lots
       DROP CONSTRAINT chk_lot_remaining, DROP CONSTRAINT chk_lot_cost_pair, DROP CONSTRAINT chk_lot_cost_range,
       DROP CONSTRAINT fk_inv_lots_item_tenant, DROP CONSTRAINT fk_inv_lots_vendor_tenant,
       DROP CONSTRAINT fk_inv_lots_movement_tenant, DROP CONSTRAINT fk_inv_lots_location, DROP CONSTRAINT fk_inv_lots_line,
       DROP COLUMN location_id, DROP COLUMN invoice_line_id, DROP COLUMN currency_code,
       DROP COLUMN cost_minor, DROP COLUMN cost_remaining_minor;
     COMMENT ON COLUMN inventory.purchase_lots.unit_cost_paise IS NULL`],

  ['movements: drop v29 constraints, indexes, columns',
    `DROP INDEX inventory.idx_inv_movements_asof;
     DROP INDEX inventory.uq_inv_movements_line_posting;
     ALTER TABLE inventory.movements
       DROP CONSTRAINT chk_movement_type, DROP CONSTRAINT chk_movement_sign,
       DROP CONSTRAINT chk_movement_ref,  DROP CONSTRAINT chk_movement_cogs_ccy,
       DROP CONSTRAINT fk_inv_movements_item_tenant, DROP CONSTRAINT fk_inv_movements_location,
       DROP COLUMN location_id, DROP COLUMN occurred_at, DROP COLUMN cogs_minor, DROP COLUMN currency_code;
     COMMENT ON COLUMN inventory.movements.cogs_paise IS NULL`],

  ['drop document + import tables',
    `ALTER TABLE inventory.import_rows DROP CONSTRAINT fk_inv_import_rows_line, DROP CONSTRAINT fk_inv_import_rows_alias;
     DROP TABLE inventory.purchase_invoice_lines;
     DROP TABLE inventory.purchase_invoices;
     DROP TABLE inventory.item_aliases;
     DROP TABLE inventory.import_rows;
     DROP TABLE inventory.import_batches`],

  ['vendors / items: drop v29 columns, trigger, indexes',
    `DROP TRIGGER trg_updated_at ON inventory.vendors;
     ALTER TABLE inventory.vendors DROP CONSTRAINT chk_vendor_tax_id_pair, DROP COLUMN tax_id, DROP COLUMN tax_id_type;
     ALTER TABLE inventory.items DROP COLUMN base_unit;
     DROP INDEX inventory.uq_inv_movements_tenant_id;
     DROP INDEX inventory.uq_inv_vendors_tenant_id;
     DROP INDEX inventory.uq_inv_items_tenant_id;
     DROP INDEX tenant.uq_locations_tenant_id`],

  ['drop platform.currencies', `DROP TABLE platform.currencies`],
  ['remove v29 record', `DELETE FROM platform.schema_migrations WHERE version = 'v29'`],
];

(async () => {
  console.log(`Rolling back V29 (inventory purchasing — expand)${CHECK_ONLY ? ' — CHECK ONLY, no writes' : ''}...\n`);
  const client = await getClient();
  let failed = false;
  try {
    await client.query(CHECK_ONLY ? 'BEGIN READ ONLY' : 'BEGIN');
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
      console.log(failed ? '\nRollback preconditions FAILED — nothing changed.' : '\nPreconditions passed. Check-only mode — nothing changed.');
      client.release();
      process.exit(failed ? 1 : 0);
    }
    for (const [label, sql] of STEPS) {
      try { await client.query(sql); console.log(`  ✓ ${label}`); }
      catch (err) { console.error(`  ✗ ${label}`); console.error(`    ${err.message}`); throw err; }
    }
    await client.query('COMMIT');
    console.log('\n  ✓ v29 rolled back.');
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('\nV29 rollback FAILED — nothing changed.');
    console.error(err.message);
    client.release();
    process.exit(1);
  }
  client.release();
  process.exit(0);
})();
