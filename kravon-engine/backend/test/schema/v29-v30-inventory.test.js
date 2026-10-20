'use strict';

/**
 * v29 (expand) / v30 (contract) / v29 rollback — on a production-shaped database
 * carrying production-like inventory data (test/fixtures/inventory/).
 */

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');

const { startDatabase, buildProductionShaped, mustMigrate, FIXTURES } = require('../helpers/db');
const { snapshot, diff } = require('../../db/catalog-snapshot');
const { fingerprint } = require('../../db/data-fingerprint');

const V29 = 'v29-inventory-purchasing-expand.js';
const V30 = 'v30-inventory-purchasing-contract.js';
const V29_DOWN = path.join('rollback', 'v29-inventory-purchasing-expand.down.js');
const RT = '11111111-0000-0000-0000-000000000001';
const RT_LOC = '22222222-0000-0000-0000-000000000001';
const CBT = '11111111-0000-0000-0000-000000000002';
const CBT_LOC = '22222222-0000-0000-0000-000000000002';

const NEW_TABLES = ['inventory.import_batches', 'inventory.import_rows', 'inventory.item_aliases',
  'inventory.purchase_invoices', 'inventory.purchase_invoice_lines', 'platform.currencies'];

let base;               // production-shaped + production-like inventory, pre-v29
let beforeCatalog, beforeData;
const open = [];
async function clone() { const db = await startDatabase({ from: base }); open.push(db); return db; }
const snap = db => snapshot((t, p) => db.query(t, p));
const recorded = async db => (await db.query(`SELECT version FROM platform.schema_migrations`)).rows.map(r => r.version);

async function expectError(db, sql, sqlstate) {
  await assert.rejects(db.query(sql), err => { assert.equal(err.code, sqlstate, `${err.code}: ${err.message}`); return true; });
}

before(async () => {
  base = await startDatabase();
  await buildProductionShaped(base);
  await base.execFile(path.join(FIXTURES, 'inventory', 'production-like-inventory.sql'));
  beforeCatalog = await snap(base);
  beforeData = await fingerprint(base);
});
after(async () => { for (const db of [...open, base]) await db.stop(); });

/* ── Expand ────────────────────────────────────────────────────────────── */

test('v29 --check passes on production-like data and changes nothing', async () => {
  const db = await clone();
  const r = await db.migrate(V29, ['--check']);
  assert.equal(r.code, 0, r.output);
  assert.deepEqual(diff(beforeCatalog, await snap(db)), {});
  assert.deepEqual(await fingerprint(db), beforeData);
});

test('v29 is purely additive: no existing column, constraint, index, view, trigger or enum changes', async () => {
  const db = await clone();
  await mustMigrate(db, V29);
  const d = diff(beforeCatalog, await snap(db));
  for (const [section, { onlyA }] of Object.entries(d)) {
    assert.deepEqual(onlyA, [], `${section}: pre-existing objects changed or removed`);
  }
  // Sanity: the additions really are there.
  const added = Object.fromEntries(Object.entries(d).map(([s, { onlyB }]) => [s, onlyB.length]));
  assert.ok(added.columns > 100 && added.constraints > 40 && added.indexes > 15, JSON.stringify(added));
});

test('v29 preserves every pre-existing row, column value and inventory balance', async () => {
  const db = await clone();
  await mustMigrate(db, V29);
  const afterData = await fingerprint(db, { excludeTables: NEW_TABLES });
  assert.deepEqual(afterData.hashes, beforeData.hashes);
  assert.deepEqual(afterData.balances, beforeData.balances);
  const expectedCounts = { ...beforeData.counts, 'platform.schema_migrations': beforeData.counts['platform.schema_migrations'] + 1 };
  assert.deepEqual(afterData.counts, expectedCounts);
  for (const t of NEW_TABLES.filter(t => t !== 'platform.currencies')) {
    assert.equal(Number((await db.query(`SELECT count(*) AS n FROM ${t}`)).rows[0].n), 0, t);
  }
});

test('v29 backfill: single location, created_at, cost pools, cogs, legacy INR currency', async () => {
  const db = await clone();
  await mustMigrate(db, V29);
  const q = async sql => (await db.query(sql)).rows[0];
  assert.equal(Number((await q(`SELECT count(*) AS n FROM inventory.movements WHERE location_id IS DISTINCT FROM '${RT_LOC}'`)).n), 0);
  assert.equal(Number((await q(`SELECT count(*) AS n FROM inventory.movements WHERE occurred_at <> created_at`)).n), 0);
  assert.equal(Number((await q(`SELECT count(*) AS n FROM inventory.movements
    WHERE cogs_minor IS DISTINCT FROM cogs_paise OR (cogs_minor IS NOT NULL) <> (currency_code = 'INR')`)).n), 0);
  assert.equal(Number((await q(`SELECT count(*) AS n FROM inventory.purchase_lots
    WHERE location_id <> '${RT_LOC}' OR currency_code <> 'INR'
       OR cost_minor IS DISTINCT FROM round(unit_cost_paise * quantity_received)
       OR cost_remaining_minor IS DISTINCT FROM CASE WHEN unit_cost_paise IS NULL THEN NULL
            WHEN quantity_remaining = 0 THEN 0 ELSE round(unit_cost_paise * quantity_remaining) END`)).n), 0);
  assert.equal(Number((await q(`SELECT count(*) AS n FROM inventory.purchase_lots WHERE cost_minor IS NULL`)).n), 3);
  const cur = await db.query(`SELECT code, exponent FROM platform.currencies WHERE code IN ('INR','JPY','KWD') ORDER BY code`);
  assert.deepEqual(cur.rows, [{ code: 'INR', exponent: 2 }, { code: 'JPY', exponent: 0 }, { code: 'KWD', exponent: 3 }]);
});

test('v29 re-run after success is a no-op', async () => {
  const db = await clone();
  await mustMigrate(db, V29);
  const cat = await snap(db); const data = await fingerprint(db);
  const r = await db.migrate(V29);
  assert.equal(r.code, 0);
  assert.match(r.output, /already recorded — nothing to do/);
  assert.deepEqual(diff(cat, await snap(db)), {});
  assert.deepEqual(await fingerprint(db), data);
});

test('v29 aborts cleanly when a tenant with inventory has two outlets (never guesses a location)', async () => {
  const db = await clone();
  await db.exec(`INSERT INTO tenant.locations (tenant_id, name) VALUES ('${RT}', 'RT second outlet')`);
  const cat = await snap(db); const data = await fingerprint(db);
  const r = await db.migrate(V29);
  assert.equal(r.code, 1);
  assert.match(r.output, /tenant 'royal-tandoor' has 2 active locations/);
  assert.deepEqual(diff(cat, await snap(db)), {});
  assert.deepEqual(await fingerprint(db), data);
  assert.ok(!(await recorded(db)).includes('v29'));
});

test('v29 aborts cleanly when a tenant with inventory has no outlet', async () => {
  const db = await clone();
  await db.exec(`UPDATE tenant.locations SET deleted_at = NOW() WHERE tenant_id = '${RT}'`);
  const r = await db.migrate(V29);
  assert.equal(r.code, 1);
  assert.match(r.output, /tenant 'royal-tandoor' has 0 active locations/);
  assert.ok(!(await recorded(db)).includes('v29'));
});

test('v29 failing mid-way leaves no partial objects or partial backfill', async () => {
  const db = await clone();
  // Collide with a late step (the view) so the earlier DDL and both backfills have already run in the transaction.
  await db.exec(`CREATE VIEW inventory.stock_levels_by_location AS SELECT 1 AS x`);
  const cat = await snap(db); const data = await fingerprint(db);
  const r = await db.migrate(V29);
  assert.equal(r.code, 1);
  assert.match(r.output, /rolled back, nothing changed/);
  assert.deepEqual(diff(cat, await snap(db)), {});
  assert.deepEqual(await fingerprint(db), data);
});

test('v29 aborts on an unsupported tenant currency', async () => {
  const db = await clone();
  await db.exec(`UPDATE tenant.restaurants SET settings = settings || '{"currency":"XAU"}' WHERE id = '${CBT}'`);
  const r = await db.migrate(V29);
  assert.equal(r.code, 1);
  assert.match(r.output, /unsupported tenant currency: cafe-bodhi-tree=XAU/);
});

test('v29 lock_timeout: aborts instead of queueing behind a long transaction', async t => {
  if (base.engine !== 'postgres') return t.skip('needs a real multi-session server (TEST_PG_ADMIN_URL)');
  const db = await clone();
  const { Client } = require('pg');
  const holder = new Client({ connectionString: db.url });
  await holder.connect();
  try {
    await holder.query(`BEGIN; SELECT count(*) FROM inventory.movements`);   // ACCESS SHARE held open
    const started = Date.now();
    const r = await db.migrate(V29);
    assert.equal(r.code, 1);
    assert.match(r.output, /lock timeout/);
    assert.ok(Date.now() - started < 30000);
  } finally { await holder.query('ROLLBACK'); await holder.end(); }
  assert.ok(!(await recorded(db)).includes('v29'));
});

test('v29 tenant/outlet integrity: cross-tenant references are refused by the database', async () => {
  const db = await clone();
  await mustMigrate(db, V29);
  await db.exec(`
    INSERT INTO inventory.items   (id, tenant_id, name, unit, base_unit) VALUES
      ('55555555-0000-0000-0000-000000000001', '${CBT}', 'Milk', 'ml', 'ml'),
      ('55555555-0000-0000-0000-000000000002', '${RT}',  'Ghee', 'g',  'g');
    INSERT INTO inventory.vendors (id, tenant_id, name) VALUES
      ('66666666-0000-0000-0000-000000000001', '${CBT}', 'Bodhi Dairy'),
      ('66666666-0000-0000-0000-000000000002', '${RT}',  'RT Dairy');`);
  await expectError(db, `INSERT INTO inventory.purchase_lots (tenant_id, inventory_item_id, location_id, vendor_id, quantity_received, quantity_remaining)
    VALUES ('${RT}', '55555555-0000-0000-0000-000000000002', '${RT_LOC}', '66666666-0000-0000-0000-000000000001', 1, 1)`, '23503');
  await expectError(db, `INSERT INTO inventory.movements (tenant_id, inventory_item_id, location_id, movement_type, quantity)
    VALUES ('${RT}', '55555555-0000-0000-0000-000000000002', '${CBT_LOC}', 'adjustment', 1)`, '23503');
  await expectError(db, `INSERT INTO inventory.movements (tenant_id, inventory_item_id, movement_type, quantity)
    VALUES ('${RT}', '55555555-0000-0000-0000-000000000001', 'adjustment', 1)`, '23503');
  await expectError(db, `INSERT INTO inventory.import_batches (tenant_id, location_id, source, currency_code, file_name, file_sha256, file_size_bytes, status)
    VALUES ('${RT}', '${CBT_LOC}', 'generic_csv', 'INR', 'x', repeat('c', 64), 1, 'ready')`, '23503');
  await expectError(db, `INSERT INTO inventory.item_aliases (tenant_id, source, source_name, source_name_key, source_unit, source_unit_key, target, inventory_item_id, base_qty_per_source_unit)
    VALUES ('${RT}', 'generic_csv', 'Milk', 'MILK', 'L', 'L', 'item', '55555555-0000-0000-0000-000000000001', 1000)`, '23503');
  await expectError(db, `INSERT INTO inventory.purchase_invoices (tenant_id, location_id, vendor_id, source, invoice_number, invoice_number_key,
      invoice_date, received_date, currency_code, gross_minor, discount_minor, net_minor, tax_minor, recoverable_tax_minor,
      rounding_minor, total_minor, source_total_minor, content_hash)
    VALUES ('${RT}', '${RT_LOC}', '66666666-0000-0000-0000-000000000001', 'manual', '1', '1', '2026-09-01', '2026-09-01', 'INR',
            0, 0, 0, 0, 0, 0, 0, 0, repeat('a', 64))`, '23503');
});

test('v29 document invariants: totals, tax, cost and posting idempotency are enforced by the database', async () => {
  const db = await clone();
  await mustMigrate(db, V29);
  await db.exec(`
    INSERT INTO inventory.items (id, tenant_id, name, unit, base_unit) VALUES ('55555555-0000-0000-0000-000000000002', '${RT}', 'Ghee', 'g', 'g');
    INSERT INTO inventory.vendors (id, tenant_id, name) VALUES ('66666666-0000-0000-0000-000000000002', '${RT}', 'RT Dairy');
    INSERT INTO inventory.purchase_invoices (id, tenant_id, location_id, vendor_id, source, invoice_number, invoice_number_key,
      invoice_date, received_date, currency_code, gross_minor, discount_minor, net_minor, tax_minor, recoverable_tax_minor,
      rounding_minor, total_minor, source_total_minor, content_hash)
    VALUES ('88888888-0000-0000-0000-000000000001', '${RT}', '${RT_LOC}', '66666666-0000-0000-0000-000000000002', 'manual',
            'RAW/SI/065358', 'RAWSI065358', '2026-09-02', '2026-09-02', 'INR', 1352500, 0, 1352500, 67626, 67626, -1, 1420125, 1420125, repeat('b', 64));
    INSERT INTO inventory.purchase_invoice_lines (id, tenant_id, invoice_id, line_no, line_kind, description, inventory_item_id, is_stock,
      source_quantity, source_unit, base_unit, conversion_factor, base_quantity, gross_minor, net_minor, tax_minor, recoverable_tax_minor,
      rounding_minor, total_minor, cost_minor, tax_lines)
    VALUES ('99999999-0000-0000-0000-000000000001', '${RT}', '88888888-0000-0000-0000-000000000001', 1, 'item', 'P_SUNFLOWER OIL',
            '55555555-0000-0000-0000-000000000002', TRUE, 5, 'TIN', 'g', 13650, 68250, 1352500, 1352500, 67626, 67626, -1, 1420125, 1352499,
            '[{"code":"CGST","amount_minor":33813,"recoverable":true},{"code":"SGST","amount_minor":33813,"recoverable":true}]');
    INSERT INTO inventory.movements (tenant_id, inventory_item_id, location_id, movement_type, quantity, reference_type, reference_id)
    VALUES ('${RT}', '55555555-0000-0000-0000-000000000002', '${RT_LOC}', 'purchase', 68250, 'purchase_invoice_line', '99999999-0000-0000-0000-000000000001');`);
  // the real ₹14,201.25 line: 1-paisa display-rounding residual, fully recoverable GST → cost 13,524.99
  await expectError(db, `INSERT INTO inventory.movements (tenant_id, inventory_item_id, location_id, movement_type, quantity, reference_type, reference_id)
    VALUES ('${RT}', '55555555-0000-0000-0000-000000000002', '${RT_LOC}', 'purchase', 68250, 'purchase_invoice_line', '99999999-0000-0000-0000-000000000001')`, '23505');
  await expectError(db, `UPDATE inventory.purchase_invoices SET source_total_minor = 1420124`, '23514');
  await expectError(db, `UPDATE inventory.purchase_invoice_lines SET cost_minor = 1352500`, '23514');                 // ignores rounding
  await expectError(db, `UPDATE inventory.purchase_invoice_lines SET recoverable_tax_minor = 0`, '23514');            // cost would change
  await expectError(db, `UPDATE inventory.purchase_invoices SET recoverable_tax_minor = 70000`, '23514');             // > tax
  await expectError(db, `INSERT INTO inventory.purchase_invoice_lines (tenant_id, invoice_id, line_no, line_kind, description, is_stock,
      charge_code, total_minor, cost_minor, gross_minor, net_minor)
    VALUES ('${RT}', '88888888-0000-0000-0000-000000000001', 2, 'charge', 'FREIGHT', FALSE, 'freight', 500, 500, 500, 500)`, '23514');  // treatment required
  await db.exec(`INSERT INTO inventory.purchase_invoice_lines (tenant_id, invoice_id, line_no, line_kind, description, is_stock,
      charge_code, charge_treatment, total_minor, cost_minor, gross_minor, net_minor)
    VALUES ('${RT}', '88888888-0000-0000-0000-000000000001', 2, 'charge', 'FREIGHT', FALSE, 'freight', 'expensed', 500, 500, 500, 500)`);
  await expectError(db, `INSERT INTO inventory.movements (tenant_id, inventory_item_id, location_id, movement_type, quantity)
    VALUES ('${RT}', '55555555-0000-0000-0000-000000000002', '${RT_LOC}', 'wastage', 1)`, '23514');
  await expectError(db, `UPDATE inventory.purchase_invoices SET currency_code = 'XYZ'`, '23503');
});

/* ── Rollback ──────────────────────────────────────────────────────────── */

test('v29 rollback restores the exact pre-v29 catalog and data; v29 can then be re-applied', async () => {
  const db = await clone();
  await mustMigrate(db, V29);
  const r = await db.run(path.join('db', 'migrations', V29_DOWN));
  assert.equal(r.code, 0, r.output);
  assert.deepEqual(diff(beforeCatalog, await snap(db)), {});
  assert.deepEqual(await fingerprint(db), beforeData);
  await mustMigrate(db, V29);
  assert.ok((await recorded(db)).includes('v29'));
});

test('v29 rollback refuses when it would destroy v29 feature data', async () => {
  const db = await clone();
  await mustMigrate(db, V29);
  await db.exec(`INSERT INTO inventory.import_batches (tenant_id, location_id, source, currency_code, file_name, file_sha256, file_size_bytes, status)
    VALUES ('${RT}', '${RT_LOC}', 'petpooja_purchase_detail', 'INR', 'ms.csv', repeat('a', 64), 1, 'needs_review')`);
  const cat = await snap(db);
  const r = await db.run(path.join('db', 'migrations', V29_DOWN));
  assert.equal(r.code, 1);
  assert.match(r.output, /1 row\(s\) in import_batches/);
  assert.deepEqual(diff(cat, await snap(db)), {});
});

/* ── Contract ──────────────────────────────────────────────────────────── */

test('v30 refuses to run without --confirm-app-ready', async () => {
  const db = await clone();
  await mustMigrate(db, V29);
  const r = await db.migrate(V30);
  assert.equal(r.code, 1);
  assert.match(r.output, /Refusing to run without --confirm-app-ready/);
  assert.ok(!(await recorded(db)).includes('v30'));
});

test('v30 refuses to run before v29', async () => {
  const db = await clone();
  const r = await db.migrate(V30, ['--confirm-app-ready']);
  assert.equal(r.code, 1);
  assert.match(r.output, /v29 is not recorded/);
});

test('v30 end state: NOT NULL outlet/currency, FIFO exhaustion, RESTRICT deletes, unique names', async () => {
  const db = await clone();
  await mustMigrate(db, V29);
  await mustMigrate(db, V30, ['--confirm-app-ready']);
  const data = await fingerprint(db, { excludeTables: NEW_TABLES });
  assert.deepEqual(data.hashes, beforeData.hashes);
  assert.deepEqual(data.balances, beforeData.balances);
  await expectError(db, `INSERT INTO inventory.movements (tenant_id, inventory_item_id, movement_type, quantity)
    VALUES ('${RT}', '33333333-0000-0000-0000-000000000001', 'adjustment', 1)`, '23502');
  await expectError(db, `UPDATE inventory.purchase_lots SET quantity_remaining = 0
    WHERE cost_minor IS NOT NULL AND quantity_remaining > 0`, '23514');
  await expectError(db, `DELETE FROM inventory.items WHERE id = '33333333-0000-0000-0000-000000000001'`, '23503');
  await db.exec(`INSERT INTO inventory.items (tenant_id, name, base_unit) VALUES ('${CBT}', 'Ghee', 'g')`);
  await expectError(db, `INSERT INTO inventory.items (tenant_id, name, base_unit) VALUES ('${CBT}', '  ghee ', 'g')`, '23505');
  await db.exec(`INSERT INTO inventory.items (tenant_id, name, base_unit) VALUES ('${RT}', 'Ghee', 'g')`);   // other tenant: fine
});

test('v30 aborts on duplicate live item names instead of silently merging', async () => {
  const db = await clone();
  await mustMigrate(db, V29);
  await db.exec(`INSERT INTO inventory.items (tenant_id, name) VALUES ('${CBT}', 'Paneer'), ('${CBT}', 'paneer ')`);
  const r = await db.migrate(V30, ['--confirm-app-ready']);
  assert.equal(r.code, 1);
  assert.match(r.output, /tenant 'cafe-bodhi-tree' has 2 live items named 'paneer'/);
  assert.ok(!(await recorded(db)).includes('v30'));
});

/* ── Production runbook artefacts ──────────────────────────────────────── */

const fs = require('fs');
const os = require('os');
const EXPECTED_AFTER = path.join(FIXTURES, 'production-history', 'expected-catalog-after-v29.json');
// The operator scripts force a read-only session via a startup option; PGlite ignores
// startup options, so on PGlite the scripts must (and do) refuse to run.
const REAL_PG = Boolean(process.env.TEST_PG_ADMIN_URL);

test('production-shaped + v29 equals the committed expected post-v29 catalog (the runbook target)', async () => {
  const db = await clone();
  await mustMigrate(db, V29);
  assert.deepEqual(diff(JSON.parse(fs.readFileSync(EXPECTED_AFTER, 'utf8')), await snap(db)), {});
});

test('runbook scripts: schema-snapshot, data-fingerprint and verify-v29 pass on a correct migration', { skip: !REAL_PG && 'needs a server that honours startup options (TEST_PG_ADMIN_URL)' }, async () => {
  const db = await clone();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kravon-v29-'));
  const fp = path.join(tmp, 'before.json');
  assert.equal((await db.run('db/scripts/data-fingerprint.js', ['--out', fp])).code, 0);
  await mustMigrate(db, V29);
  const cmp = await db.run('db/scripts/data-fingerprint.js',
    ['--compare', fp, '--allow-migration', 'v29', '--allow-seeded', 'platform.currencies']);
  assert.equal(cmp.code, 0, cmp.output);
  const ver = await db.run('db/scripts/verify-v29.js');
  assert.equal(ver.code, 0, ver.output);
  const sch = await db.run('db/scripts/schema-snapshot.js', ['--compare', EXPECTED_AFTER]);
  assert.equal(sch.code, 0, sch.output);
  assert.match(sch.output, /Schema matches snapshot/);
});

test('runbook scripts detect a broken backfill and changed legacy data', { skip: !REAL_PG && 'needs a server that honours startup options (TEST_PG_ADMIN_URL)' }, async () => {
  const db = await clone();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kravon-v29-'));
  const fp = path.join(tmp, 'before.json');
  assert.equal((await db.run('db/scripts/data-fingerprint.js', ['--out', fp])).code, 0);
  await mustMigrate(db, V29);
  await db.exec(`UPDATE inventory.movements SET location_id = NULL, notes = 'tampered'
                 WHERE id = (SELECT id FROM inventory.movements ORDER BY id LIMIT 1)`);
  const ver = await db.run('db/scripts/verify-v29.js');
  assert.equal(ver.code, 1);
  assert.match(ver.output, /✗ movements: location = the tenant's single location/);
  const cmp = await db.run('db/scripts/data-fingerprint.js', ['--compare', fp, '--allow-migration', 'v29', '--allow-seeded', 'platform.currencies']);
  assert.equal(cmp.code, 1);
  assert.match(cmp.output, /content changed: inventory\.movements/);
});

test('runbook scripts refuse (non-zero exit) when the server does not enforce a read-only session', { skip: REAL_PG && 'PGlite-only: real servers enforce it' }, async () => {
  const db = await clone();
  for (const [script, args] of [['db/scripts/verify-v29.js', []], ['db/scripts/schema-snapshot.js', ['--compare', EXPECTED_AFTER]],
                                ['db/scripts/data-fingerprint.js', ['--out', path.join(os.tmpdir(), 'never.json')]]]) {
    const r = await db.run(script, args);
    assert.notEqual(r.code, 0, script);
    assert.match(r.output, /session is not read-only — refusing to continue/, script);
  }
});

test('v29 needs none of v21 / v22 / v28; v28 still reconciles history afterwards', async () => {
  const db = await clone();                                   // production-shaped: v21, v22, v22b, v28 unrecorded
  await mustMigrate(db, V29);
  await mustMigrate(db, 'v21-indexes.js');
  await mustMigrate(db, 'v22-seed-roles.js');
  await mustMigrate(db, 'v28-reconcile-history.js');
  const v = await recorded(db);
  for (const x of ['v21', 'v22', 'v22b', 'v28', 'v29']) assert.ok(v.includes(x), x);
});
