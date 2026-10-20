'use strict';

/**
 * Row counts for every application table, plus content hashes of every
 * PRE-EXISTING column of the tables v29 touches, plus inventory balances.
 * Equal fingerprints before and after a migration = no existing data changed.
 */

const { APP_SCHEMAS } = require('./catalog-snapshot');

// Columns that existed before v29. Hashing only these proves v29 left them alone.
const LEGACY_COLUMNS = {
  'inventory.items':         'id, tenant_id, name, unit, low_stock_threshold, metadata, deleted_at, created_at, updated_at',
  'inventory.vendors':       'id, tenant_id, name, phone, email, notes, metadata, deleted_at, created_at, updated_at',
  'inventory.movements':     'id, tenant_id, inventory_item_id, movement_type, quantity, reference_type, reference_id, notes, metadata, created_at, cogs_paise',
  'inventory.purchase_lots': 'id, tenant_id, inventory_item_id, movement_id, vendor_id, unit_cost_paise, quantity_received, quantity_remaining, received_at, created_at',
  'tenant.locations':        '*',
  'tenant.restaurants':      '*',
  'tenant.roles':            '*',
};

async function fingerprint(db, { excludeTables = [] } = {}) {
  const tables = (await db.query(
    `SELECT table_schema || '.' || table_name AS t FROM information_schema.tables
     WHERE table_type = 'BASE TABLE' AND table_schema = ANY($1) ORDER BY 1`, [APP_SCHEMAS]
  )).rows.map(r => r.t).filter(t => !excludeTables.includes(t));

  const counts = {};
  for (const t of tables) counts[t] = Number((await db.query(`SELECT count(*) AS n FROM ${t}`)).rows[0].n);

  const hashes = {};
  for (const [t, cols] of Object.entries(LEGACY_COLUMNS)) {
    const sel = cols === '*' ? `row_to_json(x)::text` : `(${cols.split(',').map(c => `x.${c.trim()}`).join(', ')})::text`;
    hashes[t] = (await db.query(`SELECT md5(COALESCE(string_agg(${sel}, '|' ORDER BY x.id), '')) AS h FROM ${t} x`)).rows[0].h;
  }

  const balances = {
    stock_levels: (await db.query(
      `SELECT inventory_item_id::text, current_stock::text, is_low_stock FROM inventory.stock_levels ORDER BY 1`)).rows,
    ledger_by_item: (await db.query(
      `SELECT inventory_item_id::text, sum(quantity)::text AS qty, count(*)::int AS n,
              COALESCE(sum(cogs_paise), 0)::text AS cogs_paise
       FROM inventory.movements GROUP BY 1 ORDER BY 1`)).rows,
    lots_by_item: (await db.query(
      `SELECT inventory_item_id::text, sum(quantity_received)::text AS received, sum(quantity_remaining)::text AS remaining,
              COALESCE(sum(unit_cost_paise * quantity_remaining), 0)::text AS legacy_value_paise
       FROM inventory.purchase_lots GROUP BY 1 ORDER BY 1`)).rows,
  };
  return { counts, hashes, balances };
}

module.exports = { fingerprint, LEGACY_COLUMNS };
