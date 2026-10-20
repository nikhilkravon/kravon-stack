/**
 * SCRIPT — verify-v29.js
 * Post-migration validation for v29 (expand). Read-only. Each check counts
 * violations; all must be zero. Exit 0 = pass, 1 = fail.
 *
 * Usage: node db/scripts/verify-v29.js
 */

'use strict';

process.env.PGOPTIONS = `${process.env.PGOPTIONS || ''} -c default_transaction_read_only=on`.trim();
require('dotenv').config({ path: require('path').join(__dirname, '../../.env') });

const { getClient } = require('../pool');

const SINGLE_LOCATION = t => `(SELECT l.id FROM tenant.locations l WHERE l.tenant_id = ${t} AND l.deleted_at IS NULL)`;

const CHECKS = [
  ['v29 recorded',
    `SELECT CASE WHEN EXISTS (SELECT 1 FROM platform.schema_migrations WHERE version = 'v29') THEN 0 ELSE 1 END`],
  ['currencies seeded (38) with valid exponents',
    `SELECT abs(38 - count(*)) + count(*) FILTER (WHERE exponent NOT IN (0, 2, 3)) FROM platform.currencies`],
  ['movements: location = the tenant\'s single location (pre-v29 rows)',
    `SELECT count(*) FROM inventory.movements m
     WHERE m.created_at <= (SELECT applied_at FROM platform.schema_migrations WHERE version = 'v29')
       AND m.location_id IS DISTINCT FROM ${SINGLE_LOCATION('m.tenant_id')}`],
  ['movements: occurred_at = created_at (pre-v29 rows)',
    `SELECT count(*) FROM inventory.movements m
     WHERE m.created_at <= (SELECT applied_at FROM platform.schema_migrations WHERE version = 'v29')
       AND m.occurred_at <> m.created_at`],
  ['movements: cogs_minor mirrors cogs_paise; currency set iff costed',
    `SELECT count(*) FROM inventory.movements m
     WHERE m.created_at <= (SELECT applied_at FROM platform.schema_migrations WHERE version = 'v29')
       AND (m.cogs_minor IS DISTINCT FROM m.cogs_paise OR (m.cogs_minor IS NOT NULL) <> (m.currency_code IS NOT NULL))`],
  ['lots: location, currency and cost pools backfilled from legacy columns',
    `SELECT count(*) FROM inventory.purchase_lots p
     WHERE p.created_at <= (SELECT applied_at FROM platform.schema_migrations WHERE version = 'v29')
       AND (p.location_id IS NULL OR p.currency_code IS NULL
            OR p.cost_minor IS DISTINCT FROM round(p.unit_cost_paise * p.quantity_received)
            OR p.cost_remaining_minor IS DISTINCT FROM CASE WHEN p.unit_cost_paise IS NULL THEN NULL
                 WHEN p.quantity_remaining = 0 THEN 0 ELSE round(p.unit_cost_paise * p.quantity_remaining) END)`],
  ['lots: tenant matches item, vendor and movement tenant',
    `SELECT count(*) FROM inventory.purchase_lots p
     LEFT JOIN inventory.items i ON i.id = p.inventory_item_id
     LEFT JOIN inventory.vendors v ON v.id = p.vendor_id
     LEFT JOIN inventory.movements m ON m.id = p.movement_id
     WHERE i.tenant_id <> p.tenant_id OR v.tenant_id <> p.tenant_id OR m.tenant_id <> p.tenant_id`],
  ['tenant stock (stock_levels) equals per-outlet stock summed',
    `SELECT count(*) FROM inventory.stock_levels s
     WHERE s.current_stock <> COALESCE((SELECT sum(b.current_stock) FROM inventory.stock_levels_by_location b
                                        WHERE b.inventory_item_id = s.inventory_item_id), 0)`],
  ['new document/import tables are empty (feature not yet enabled)',
    `SELECT (SELECT count(*) FROM inventory.import_batches) + (SELECT count(*) FROM inventory.purchase_invoices)
          + (SELECT count(*) FROM inventory.item_aliases)`],
  ['every new constraint is validated',
    `SELECT count(*) FROM pg_constraint WHERE NOT convalidated
       AND connamespace IN (SELECT oid FROM pg_namespace WHERE nspname IN ('inventory', 'tenant', 'platform'))`],
];

(async () => {
  const client = await getClient();
  let failed = false;
  try {
    const ro = await client.query('SHOW default_transaction_read_only');
    if (ro.rows[0].default_transaction_read_only !== 'on') throw new Error('session is not read-only — refusing to continue');
    await client.query('BEGIN READ ONLY');
    for (const [label, sql] of CHECKS) {
      const n = Number(Object.values((await client.query(sql)).rows[0])[0]);
      console.log(`  ${n === 0 ? '✓' : '✗'} ${label}${n === 0 ? '' : ` — ${n} violation(s)`}`);
      if (n !== 0) failed = true;
    }
    await client.query('ROLLBACK');
    console.log(failed ? '\nv29 verification FAILED.' : '\nv29 verification passed.');
  } finally {
    client.release();
  }
  process.exit(failed ? 1 : 0);
})().catch(err => { console.error(err.message); process.exit(1); });
