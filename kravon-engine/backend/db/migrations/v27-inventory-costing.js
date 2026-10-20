/**
 * MIGRATION — v27-inventory-costing.js
 * Adds vendor tracking and FIFO cost-lot tracking to the inventory module.
 *
 * inventory.vendors        — lightweight vendor directory, optional on any purchase
 * inventory.purchase_lots  — one row per purchase (or positive adjustment),
 *                             tracking unit cost + quantity_remaining for FIFO
 *                             consumption by later wastage/correction/negative
 *                             adjustment movements. Quantity truth still lives in
 *                             inventory.movements / inventory.stock_levels — lots
 *                             are a parallel costing ledger, not a second source
 *                             of truth for stock quantity.
 * inventory.movements.cogs_paise — cost-of-goods-sold recorded on a depleting
 *                             movement at the time it consumed FIFO lots, so the
 *                             cost basis survives even if lots are later adjusted.
 *
 * All steps are idempotent — safe to re-run.
 * Usage: node db/migrations/v27-inventory-costing.js
 */

'use strict';

require('dotenv').config({ path: require('path').join(__dirname, '../../.env') });

const { getClient } = require('../pool');

const STEPS = [

  ['vendors: create table',
    `CREATE TABLE IF NOT EXISTS inventory.vendors (
       id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
       tenant_id   UUID NOT NULL REFERENCES tenant.restaurants(id) ON DELETE CASCADE,
       name        TEXT NOT NULL,
       phone       TEXT,
       email       TEXT,
       notes       TEXT,
       metadata    JSONB NOT NULL DEFAULT '{}',
       deleted_at  TIMESTAMPTZ,
       created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
       updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
     )`],

  ['vendors: index on tenant',
    `CREATE INDEX IF NOT EXISTS idx_inventory_vendors_tenant
     ON inventory.vendors(tenant_id) WHERE deleted_at IS NULL`],

  ['purchase_lots: create table',
    `CREATE TABLE IF NOT EXISTS inventory.purchase_lots (
       id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
       tenant_id          UUID NOT NULL REFERENCES tenant.restaurants(id) ON DELETE CASCADE,
       inventory_item_id  UUID NOT NULL REFERENCES inventory.items(id) ON DELETE CASCADE,
       movement_id        UUID REFERENCES inventory.movements(id) ON DELETE SET NULL,
       vendor_id          UUID REFERENCES inventory.vendors(id) ON DELETE SET NULL,
       unit_cost_paise    BIGINT CHECK (unit_cost_paise IS NULL OR unit_cost_paise >= 0),
       quantity_received  NUMERIC(12,3) NOT NULL CHECK (quantity_received > 0),
       quantity_remaining NUMERIC(12,3) NOT NULL CHECK (quantity_remaining >= 0),
       received_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
       created_at         TIMESTAMPTZ NOT NULL DEFAULT NOW()
     )`],

  ['purchase_lots: FIFO consumption index',
    `CREATE INDEX IF NOT EXISTS idx_purchase_lots_item_fifo
     ON inventory.purchase_lots(inventory_item_id, received_at, created_at)
     WHERE quantity_remaining > 0`],

  ['purchase_lots: tenant index',
    `CREATE INDEX IF NOT EXISTS idx_purchase_lots_tenant
     ON inventory.purchase_lots(tenant_id)`],

  ['movements: add cogs_paise',
    `ALTER TABLE inventory.movements ADD COLUMN IF NOT EXISTS cogs_paise BIGINT`],

];

(async () => {
  console.log('Running V27 migration (inventory costing + vendors)...\n');

  const client = await getClient();

  try {
    await client.query('BEGIN');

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
    console.log('\n  ✓ All steps applied.\n');

  } catch (err) {
    await client.query('ROLLBACK');
    console.error('\nV27 migration FAILED — rolled back.');
    console.error(err.message);
    client.release();
    process.exit(1);
  }

  try {
    await client.query(
      `INSERT INTO platform.schema_migrations (version, name)
       VALUES ('v27', 'inventory-costing')
       ON CONFLICT (version) DO NOTHING`
    );
    console.log('  ✓ Recorded in platform.schema_migrations');
  } catch (err) {
    console.warn('  ! Could not record in schema_migrations:', err.message);
  }

  client.release();
  console.log('\nV27 complete.');
  process.exit(0);
})();
