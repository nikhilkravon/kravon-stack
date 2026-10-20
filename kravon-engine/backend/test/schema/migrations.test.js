'use strict';

/**
 * Migration chain tests — fresh install and production-shaped paths.
 *
 * Production-shaped = the history established by the 2026-10-21 read-only audit
 * (see test/fixtures/production-history/). Its catalog is pinned against the
 * audited production snapshot, so if either drifts this suite fails.
 */

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const fs = require('fs');

const { startDatabase, buildFresh, buildProductionShaped, mustMigrate, FIXTURES } = require('../helpers/db');
const { snapshot, diff } = require('../../db/catalog-snapshot');

const PROD_CATALOG = path.join(FIXTURES, 'production-history', 'production-catalog-2026-10-21.json');

// Exact differences production keeps after v21 + v28 vs a fresh install. These are
// pre-existing and out of scope for I0; listing them means any NEW drift fails the test.
const RESIDUAL_PRODUCTION_DEVIATIONS = {
  columns:     ['tenant.subscriptions.plan → restaurant_plan enum (fresh: varchar)'],
  constraints: ['tenant.notification_preferences FK without ON DELETE CASCADE'],
  indexes:     ['menu.idx_categories_surfaces not partial', 'menu.idx_menu_items_surfaces not partial'],
  triggers:    ['tenant.notification_preferences has no trg_updated_at'],
  enums:       ['legacy public.restaurant_plan enum exists'],
};

const SYSTEM_ROLES = ['owner', 'manager', 'cashier', 'kitchen', 'host', 'catering'];

let freshBase, prodBase;
const open = [];

async function clone(base) { const db = await startDatabase({ from: base.pglite }); open.push(db); return db; }
async function versions(db) {
  return (await db.query(`SELECT version, name FROM platform.schema_migrations ORDER BY version`)).rows;
}
async function snap(db) { return snapshot((t, p) => db.query(t, p)); }

// Tenants mirroring production's role state: complete, partial (4 of 6), none.
async function seedTenantsLikeProduction(db) {
  await db.exec(`
    INSERT INTO tenant.restaurants (id, slug, name) VALUES
      ('11111111-0000-0000-0000-000000000001', 'royal-tandoor',   'Royal Tandoor'),
      ('11111111-0000-0000-0000-000000000002', 'spice-of-india',  'Spice of India'),
      ('11111111-0000-0000-0000-000000000003', 'cafe-bodhi-tree', 'Cafe Bodhi Tree');
    INSERT INTO tenant.roles (tenant_id, name, is_system_role)
      SELECT '11111111-0000-0000-0000-000000000001', r, TRUE FROM unnest(ARRAY['${SYSTEM_ROLES.join("','")}']) r;
    INSERT INTO tenant.roles (tenant_id, name, is_system_role)
      SELECT '11111111-0000-0000-0000-000000000002', r, TRUE FROM unnest(ARRAY['owner','manager','cashier','kitchen']) r;
  `);
}

before(async () => {
  freshBase = await startDatabase();
  await buildFresh(freshBase, { through: 'v27-inventory-costing.js' });
  prodBase = await startDatabase();
  await buildProductionShaped(prodBase);
});

after(async () => {
  for (const db of [...open, freshBase, prodBase]) if (db) await db.stop();
});

test('fresh install: each v22 migration records its own version (no collision) before v28 runs', async () => {
  const recorded = Object.fromEntries((await versions(freshBase)).map(r => [r.version, r.name]));
  assert.equal(recorded.v22, 'seed-system-roles');
  assert.equal(recorded.v22b, 'session-billing');
  assert.equal(recorded.v28, undefined);
});

test('fresh install: v20 SQL + v21…v27 + v28 runs cleanly and records honest history', async () => {
  const db = await clone(freshBase);
  await mustMigrate(db, 'v28-reconcile-history.js');
  const recorded = Object.fromEntries((await versions(db)).map(r => [r.version, r.name]));
  for (const v of ['v20', 'v21', 'v23', 'v24', 'v25', 'v26', 'v27', 'v28']) assert.ok(recorded[v], `${v} recorded`);
  assert.equal(recorded.v22, 'seed-system-roles');
  assert.equal(recorded.v22b, 'session-billing');
});

test('production-shaped build is identical to the audited production catalog', async () => {
  const expected = JSON.parse(fs.readFileSync(PROD_CATALOG, 'utf8'));
  assert.deepEqual(diff(await snap(prodBase), expected), {});
});

test('production-shaped migration history matches production (v21, v22, v22b unrecorded)', async () => {
  const recorded = (await versions(prodBase)).map(r => r.version);
  for (const v of ['v21', 'v22', 'v22b', 'v28']) assert.ok(!recorded.includes(v), `${v} must not be recorded`);
  for (const v of ['v20', 'v23', 'v24', 'v25', 'v26', 'v27']) assert.ok(recorded.includes(v), `${v} recorded`);
});

test('v28 --check on production today: fails (v21 not run, roles incomplete) and writes nothing', async () => {
  const db = await clone(prodBase);
  await seedTenantsLikeProduction(db);
  const before = await versions(db);
  const r = await db.migrate('v28-reconcile-history.js', ['--check']);
  assert.equal(r.code, 1);
  assert.match(r.output, /v21 is not recorded/);
  assert.match(r.output, /v21 index missing: idx_orders_tenant_status_time/);
  assert.match(r.output, /tenant 'spice-of-india' — missing system roles: catering, host/);
  assert.match(r.output, /tenant 'cafe-bodhi-tree' — missing system roles: cashier, catering, host, kitchen, manager, owner/);
  assert.deepEqual(await versions(db), before);
});

test('v28 (write mode) refuses to record anything while a tenant lacks system roles', async () => {
  const db = await clone(prodBase);
  await seedTenantsLikeProduction(db);
  await mustMigrate(db, 'v21-indexes.js');
  const before = await versions(db);
  const r = await db.migrate('v28-reconcile-history.js');
  assert.equal(r.code, 1);
  assert.match(r.output, /nothing recorded/);
  assert.doesNotMatch(r.output, /v21 is not recorded/);
  assert.deepEqual(await versions(db), before);
});

test('v28 records v22, v22b, v28 once every check passes; --check first writes nothing; re-run is a no-op', async () => {
  const db = await clone(prodBase);
  await seedTenantsLikeProduction(db);
  await mustMigrate(db, 'v21-indexes.js');
  await mustMigrate(db, 'v22-seed-roles.js');   // the roles remediation — needs separate approval in production
  const beforeCheck = await versions(db);
  assert.equal((await db.migrate('v28-reconcile-history.js', ['--check'])).code, 0);
  assert.deepEqual(await versions(db), beforeCheck);

  await mustMigrate(db, 'v28-reconcile-history.js');
  const afterFirst = await versions(db);
  const byVersion = Object.fromEntries(afterFirst.map(r => [r.version, r.name]));
  assert.equal(byVersion.v22, 'seed-system-roles');
  assert.equal(byVersion.v22b, 'session-billing');
  assert.equal(byVersion.v28, 'reconcile-history');

  await mustMigrate(db, 'v28-reconcile-history.js');
  assert.deepEqual(await versions(db), afterFirst);
});

test('after v21 + v28, production differs from a fresh install only by the pinned residual deviations', async () => {
  const prod = await clone(prodBase);
  await mustMigrate(prod, 'v21-indexes.js');
  await mustMigrate(prod, 'v28-reconcile-history.js');   // no tenants → roles check passes vacuously
  const fresh = await clone(freshBase);
  await mustMigrate(fresh, 'v28-reconcile-history.js');

  const d = diff(await snap(fresh), await snap(prod));
  const summary = {
    columns:     d.columns?.onlyB.map(x => JSON.parse(x)).map(c => `${c.table_schema}.${c.table_name}.${c.column_name}`),
    constraints: d.constraints?.onlyB.map(x => JSON.parse(x).conname),
    indexes:     d.indexes?.onlyB.map(x => JSON.parse(x).indexname).sort(),
    triggers:    d.triggers?.onlyA.map(x => JSON.parse(x)).map(t => `${t.event_object_table}.${t.trigger_name}`),
    enums:       d.enums?.onlyB.map(x => JSON.parse(x).typname),
  };
  assert.deepEqual(Object.keys(d).sort(), Object.keys(RESIDUAL_PRODUCTION_DEVIATIONS).sort());
  assert.deepEqual(summary, {
    columns:     ['tenant.subscriptions.plan'],
    constraints: ['notification_preferences_tenant_id_fkey'],
    indexes:     ['idx_categories_surfaces', 'idx_menu_items_surfaces'],
    triggers:    ['notification_preferences.trg_updated_at'],
    enums:       ['restaurant_plan'],
  });
});

test('v28 aborts when a v22b object is missing, recording nothing', async () => {
  const db = await clone(freshBase);
  await db.exec(`DROP INDEX dining.idx_sessions_bill_requested`);
  const before = await versions(db);
  const r = await db.migrate('v28-reconcile-history.js');
  assert.equal(r.code, 1);
  assert.match(r.output, /index dining\.idx_sessions_bill_requested missing/);
  assert.deepEqual(await versions(db), before);
});

test('v28 rejects a pre-fix v22 row written by session-billing instead of seed-roles', async () => {
  const db = await clone(freshBase);
  await db.exec(`UPDATE platform.schema_migrations SET name = 'session-billing' WHERE version = 'v22'`);
  const r = await db.migrate('v28-reconcile-history.js');
  assert.equal(r.code, 1);
  assert.match(r.output, /'v22' is recorded as 'session-billing', not 'seed-system-roles'/);
});

test('v28 aborts when event_outbox is not the shape the poller needs', async () => {
  const db = await clone(freshBase);
  await db.exec(`ALTER TABLE platform.event_outbox ALTER COLUMN aggregate_id SET NOT NULL`);
  const r = await db.migrate('v28-reconcile-history.js');
  assert.equal(r.code, 1);
  assert.match(r.output, /event_outbox\.aggregate_id is NOT NULL/);
});

test('v26 + v27 produce the inventory schema the committed inventory code expects', async () => {
  const cols = async (t) => (await freshBase.query(
    `SELECT column_name FROM information_schema.columns WHERE table_schema = 'inventory' AND table_name = $1`, [t]
  )).rows.map(r => r.column_name).sort();
  assert.deepEqual(await cols('vendors'), ['created_at', 'deleted_at', 'email', 'id', 'metadata', 'name', 'notes', 'phone', 'tenant_id', 'updated_at']);
  assert.deepEqual(await cols('purchase_lots'), ['created_at', 'id', 'inventory_item_id', 'movement_id', 'quantity_received',
    'quantity_remaining', 'received_at', 'tenant_id', 'unit_cost_paise', 'vendor_id']);
  assert.ok((await cols('movements')).includes('cogs_paise'));
  const flag = await freshBase.query(`SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'tenant' AND table_name = 'restaurants' AND column_name = 'has_inventory'`);
  assert.equal(flag.rows.length, 1);
});
