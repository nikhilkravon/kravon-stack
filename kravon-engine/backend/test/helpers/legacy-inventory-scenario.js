/**
 * Drives the CURRENT inventory service (domains/inventory/service.js, unmodified)
 * through every manual workflow and prints a normalised JSON transcript.
 * Run as a child process against a test database (DATABASE_URL set by the harness).
 *
 * Usage: node test/helpers/legacy-inventory-scenario.js <tenantId> <nameSuffix>
 */

'use strict';

const [tenantId, suffix = ''] = process.argv.slice(2);
const inventory = require('../../domains/inventory/service');
const { query } = require('../../db/pool');

const VOLATILE = new Set(['created_at', 'updated_at', 'last_movement_at', 'received_at']);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ids = new Map();
function normalise(v) {
  if (Array.isArray(v)) return v.map(normalise);
  if (v && typeof v === 'object' && !(v instanceof Date)) {
    return Object.fromEntries(Object.entries(v).filter(([k]) => !VOLATILE.has(k)).map(([k, x]) => [k, normalise(x)]));
  }
  if (typeof v === 'string' && UUID.test(v)) { if (!ids.has(v)) ids.set(v, `<id${ids.size + 1}>`); return ids.get(v); }
  return v;
}

const transcript = [];
async function step(name, fn) {
  try { transcript.push({ step: name, ok: true, result: normalise(await fn()) }); }
  catch (err) { transcript.push({ step: name, ok: false, status: err.status || null, code: err.code || null, error: err.message }); }
}

(async () => {
  let vendor, item, other;
  await step('create vendor',  async () => (vendor = await inventory.createVendor(tenantId, { name: `Fresh Dairy${suffix}`, phone: '9000000000' })));
  await step('create item',    async () => (item = await inventory.createItem(tenantId, { name: `Paneer${suffix}`, unit: 'kg', low_stock_threshold: 2 })));
  await step('create duplicate-named item', async () => (other = await inventory.createItem(tenantId, { name: `paneer${suffix}`, unit: 'kg' })));
  await step('purchase 10 @ 300.00 from vendor', () => inventory.recordMovement(tenantId, item.id, { movement_type: 'purchase', quantity: 10, unit_cost_paise: 30000, vendor_id: vendor.id }));
  await step('purchase 5 @ 320.00, no vendor',   () => inventory.recordMovement(tenantId, item.id, { movement_type: 'purchase', quantity: 5, unit_cost_paise: 32000 }));
  await step('purchase 2 uncosted',              () => inventory.recordMovement(tenantId, item.id, { movement_type: 'purchase', quantity: 2 }));
  await step('wastage -3 (FIFO)',                () => inventory.recordMovement(tenantId, item.id, { movement_type: 'wastage', quantity: -3, notes: 'spoiled' }));
  await step('correction -8 (spans two lots)',   () => inventory.recordMovement(tenantId, item.id, { movement_type: 'correction', quantity: -8 }));
  await step('adjustment +1.5 @ 310.00',         () => inventory.recordMovement(tenantId, item.id, { movement_type: 'adjustment', quantity: 1.5, unit_cost_paise: 31000 }));
  await step('adjustment -4.5 (into uncosted lot)', () => inventory.recordMovement(tenantId, item.id, { movement_type: 'adjustment', quantity: -4.5 }));
  await step('wastage beyond stock is refused',  () => inventory.recordMovement(tenantId, item.id, { movement_type: 'wastage', quantity: -100 }));
  await step('vendor on another tenant is refused', () => inventory.recordMovement(tenantId, item.id,
    { movement_type: 'purchase', quantity: 1, vendor_id: '44444444-0000-0000-0000-00000000ffff' }));
  await step('list items',      async () => (await inventory.listItems(tenantId)).filter(i => i.name.endsWith(suffix)));
  await step('get item',        () => inventory.getItem(tenantId, item.id));
  await step('list movements',  () => inventory.listMovements(tenantId, item.id, { limit: 50 }));
  await step('lot ledger',      async () => (await query(
    `SELECT quantity_received, quantity_remaining, unit_cost_paise FROM inventory.purchase_lots
     WHERE inventory_item_id = $1 ORDER BY received_at, created_at`, [item.id])).rows);
  await step('update item',     () => inventory.updateItem(tenantId, item.id, { low_stock_threshold: 1 }));
  await step('update vendor',   () => inventory.updateVendor(tenantId, vendor.id, { notes: 'weekly' }));
  await step('list vendors',    async () => (await inventory.listVendors(tenantId)).filter(v => v.name.endsWith(suffix)));
  await step('delete duplicate item', () => inventory.deleteItem(tenantId, other.id));
  await step('delete vendor',   () => inventory.deleteVendor(tenantId, vendor.id));
  process.stdout.write('\n@@TRANSCRIPT@@' + JSON.stringify(transcript) + '@@END@@\n', () => process.exit(0));
})().catch(err => { console.error(err); process.exit(1); });
