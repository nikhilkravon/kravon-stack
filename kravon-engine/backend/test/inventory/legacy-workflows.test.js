'use strict';

/**
 * The inventory code deployed today (domains/inventory/*) must behave identically
 * before and after v29, and v30 must be impossible to run against it safely.
 */

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');

const { startDatabase, buildProductionShaped, mustMigrate, FIXTURES } = require('../helpers/db');

const V29 = 'v29-inventory-purchasing-expand.js';
const V30 = 'v30-inventory-purchasing-contract.js';
const RT = '11111111-0000-0000-0000-000000000001';
const RT_LOC = '22222222-0000-0000-0000-000000000001';
const SCENARIO = path.join('test', 'helpers', 'legacy-inventory-scenario.js');

// The deployed service reads through the pool (a second session) while its own
// transaction is open. PGlite serialises sessions, so that stalls; these tests
// need a real server: TEST_PG_ADMIN_URL=postgres://postgres@127.0.0.1:<port>/postgres
const NEEDS_REAL_PG = process.env.TEST_PG_ADMIN_URL ? false : 'needs a real multi-session PostgreSQL (TEST_PG_ADMIN_URL)';

let base;
const open = [];
async function clone() { const db = await startDatabase({ from: base }); open.push(db); return db; }

// 0xC0000409: a Windows-only libuv fail-fast when process.exit() races open pg
// sockets during teardown. It happens AFTER the transcript is flushed, so a
// complete transcript (both markers) is trusted; any other non-zero exit fails.
const WINDOWS_TEARDOWN_FAILFAST = 3221226505;

async function runScenario(db, suffix = '') {
  return runTranscript(db, SCENARIO, [RT, suffix]);
}

async function runTranscript(db, script, args) {
  const r = await db.run(script, args);
  const m = /@@TRANSCRIPT@@(.*)@@END@@/s.exec(r.output);
  assert.ok(m, `scenario did not complete (exit ${r.code}):\n${r.output.slice(-2000)}`);
  assert.ok(r.code === 0 || r.code === WINDOWS_TEARDOWN_FAILFAST, `scenario exit ${r.code}`);
  return JSON.parse(m[1]);
}

before(async () => {
  base = await startDatabase();
  await buildProductionShaped(base);
  await base.execFile(path.join(FIXTURES, 'inventory', 'production-like-inventory.sql'));
});
after(async () => { for (const db of [...open, base]) await db.stop(); });

test('every manual inventory workflow behaves identically before and after v29', { skip: NEEDS_REAL_PG }, async () => {
  const pre = await clone();
  const post = await clone();
  await mustMigrate(post, V29);
  const a = await runScenario(pre);
  const b = await runScenario(post);
  assert.deepEqual(b, a);

  // The transcript itself is the behaviour we are preserving — pin the key outcomes.
  const by = Object.fromEntries(a.map(s => [s.step, s]));
  assert.equal(by['create duplicate-named item'].ok, true);
  assert.equal(by['wastage -3 (FIFO)'].result.cogs_paise, 90000);
  assert.equal(by['correction -8 (spans two lots)'].result.cogs_paise, 7 * 30000 + 32000);
  assert.equal(by['wastage beyond stock is refused'].status, 409);
  assert.equal(by['vendor on another tenant is refused'].status, 400);
  assert.ok(a.every(s => s.ok || ['wastage beyond stock is refused', 'vendor on another tenant is refused'].includes(s.step)),
    JSON.stringify(a.filter(s => !s.ok)));
});

test('rows written by the current code after v29 get safe defaults (no silent outlet assignment)', { skip: NEEDS_REAL_PG }, async () => {
  const db = await clone();
  await mustMigrate(db, V29);
  await runScenario(db, ' (post)');
  const m = (await db.query(`SELECT count(*) FILTER (WHERE location_id IS NULL) AS unlocated, count(*) FILTER (WHERE occurred_at IS NULL) AS undated,
    count(*) AS n FROM inventory.movements m JOIN inventory.items i ON i.id = m.inventory_item_id WHERE i.name LIKE '%(post)'`)).rows[0];
  assert.equal(Number(m.unlocated), Number(m.n));   // left NULL until v30 — never guessed at write time
  assert.equal(Number(m.undated), 0);               // occurred_at defaults to insert time, like created_at
});

test('data written by the current code BEFORE v29 is backfilled correctly by v29', { skip: NEEDS_REAL_PG }, async () => {
  const db = await clone();
  await runScenario(db, ' (pre)');
  await mustMigrate(db, V29);
  const bad = (await db.query(`
    SELECT count(*) AS n FROM inventory.purchase_lots p JOIN inventory.items i ON i.id = p.inventory_item_id
    WHERE i.name LIKE '%(pre)' AND (p.location_id <> '${RT_LOC}'
      OR p.cost_minor IS DISTINCT FROM round(p.unit_cost_paise * p.quantity_received)
      OR p.cost_remaining_minor IS DISTINCT FROM CASE WHEN p.unit_cost_paise IS NULL THEN NULL
           WHEN p.quantity_remaining = 0 THEN 0 ELSE round(p.unit_cost_paise * p.quantity_remaining) END)`)).rows[0];
  assert.equal(Number(bad.n), 0);
});

test('hard-deleting an item still cascades exactly as before after v29 (delete behaviour unchanged)', async () => {
  for (const migrated of [false, true]) {
    const db = await clone();
    if (migrated) await mustMigrate(db, V29);
    await db.exec(`DELETE FROM inventory.items WHERE id = '33333333-0000-0000-0000-000000000001'`);
    const left = (await db.query(`SELECT
      (SELECT count(*) FROM inventory.movements WHERE inventory_item_id = '33333333-0000-0000-0000-000000000001') AS m,
      (SELECT count(*) FROM inventory.purchase_lots WHERE inventory_item_id = '33333333-0000-0000-0000-000000000001') AS l`)).rows[0];
    assert.deepEqual([Number(left.m), Number(left.l)], [0, 0], `migrated=${migrated}`);
  }
});

test('v30 absorbs expand-window rows, after which the CURRENT code can no longer write (I3 must ship first)', { skip: NEEDS_REAL_PG }, async () => {
  const db = await clone();
  await mustMigrate(db, V29);
  await runScenario(db, ' (window)');                         // pre-I3 writes during the expand window
  await mustMigrate(db, V30, ['--confirm-app-ready']);        // re-backfills them; constraints validate
  const unlocated = (await db.query(`SELECT count(*) AS n FROM inventory.movements WHERE location_id IS NULL`)).rows[0];
  assert.equal(Number(unlocated.n), 0);
  const t = await runScenario(db, ' (after-v30)');
  const purchase = t.find(s => s.step === 'purchase 10 @ 300.00 from vendor');
  assert.equal(purchase.ok, false);
  assert.equal(purchase.code, '23502');                       // NOT NULL location_id — the documented dependency
});

test('tenant resolution and the inventory feature gate are identical before and after v29', { skip: NEEDS_REAL_PG }, async () => {
  const script = path.join('test', 'helpers', 'tenant-resolution-scenario.js');
  const slugs = ['royal-tandoor', 'cafe-bodhi-tree', 'spice-of-india', 'avartana', 'no-such-restaurant'];
  const pre = await clone();
  const post = await clone();
  await mustMigrate(post, V29);
  const a = await runTranscript(pre, script, slugs);
  const b = await runTranscript(post, script, slugs);
  assert.deepEqual(b, a);
  const by = Object.fromEntries(a.map(t => [t.slug, t]));
  assert.equal(by['royal-tandoor'].tenant.tenant_id, RT);
  assert.equal(by['royal-tandoor'].inventory_gate.status, 403);   // has_inventory is off for every tenant
  assert.equal(by['no-such-restaurant'].resolved.status, 404);
});
