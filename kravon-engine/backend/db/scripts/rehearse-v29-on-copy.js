/**
 * SCRIPT — rehearse-v29-on-copy.js
 * Full v29 rehearsal against an ISOLATED RESTORED COPY of production.
 * Never reads DATABASE_URL or backend/.env for its target.
 *
 * Phase 1 — identify (read-only; run first, inspect the output):
 *   node db/scripts/rehearse-v29-on-copy.js --target-url <restored-copy-url> --identify
 *
 * Phase 2 — rehearse (writes to the copy):
 *   node db/scripts/rehearse-v29-on-copy.js --target-url <url> --confirm-identity <token from phase 1> --out <dir>
 *
 * Identity guards (all must hold before any write):
 *   - target host:port differs from the host:port in backend/.env (production);
 *   - --confirm-identity equals <system_identifier>-<postmaster start epoch> reported by the
 *     server NOW — ties approval to the exact running instance inspected in phase 1.
 *     (A restored copy can share production's system_identifier; the start time and the
 *     host check are what make the token specific to the copy.)
 *
 * TLS: controlled by the URL (append ?sslmode=no-verify or ?sslmode=require), which
 * node-postgres applies to this script and to every child migration/check script.
 *
 * Rehearsal (stops at the first failure; leaves the copy in the post-v29 state):
 *   1. schema == audited production catalog            → else STOP before any write
 *   2. v29 --check;  schema + data fingerprints (before)
 *   3. v29 (timed; lock waits and blocked sessions sampled every 25 ms)
 *   4. verify-v29;  data fingerprint compare;  schema == expected post-v29 catalog
 *   5. rollback --check;  rollback;  schema == before;  data == before
 *   6. v29 again;  verify-v29;  schema == expected post-v29 catalog;  v29 re-run is a no-op
 *   7. round-trip latency sample → production lock-window estimate
 */

'use strict';

const path = require('path');
const fs = require('fs');
const { spawn } = require('child_process');
const { Client } = require('pg');

const BACKEND = path.join(__dirname, '..', '..');
const FIX = path.join(BACKEND, 'test', 'fixtures', 'production-history');
const AUDITED = path.join(FIX, 'production-catalog-2026-10-21.json');
const EXPECTED_AFTER = path.join(FIX, 'expected-catalog-after-v29.json');
const V29 = path.join('db', 'migrations', 'v29-inventory-purchasing-expand.js');
const V29_DOWN = path.join('db', 'migrations', 'rollback', 'v29-inventory-purchasing-expand.down.js');
const APP_NAME = 'kravon-v29-rehearsal';

const args = process.argv.slice(2);
const arg = n => { const i = args.indexOf(n); return i > -1 ? args[i + 1] : null; };
const TARGET = arg('--target-url');
const OUT = path.resolve(arg('--out') || `v29-rehearsal-${Date.now()}`);

function productionHostPort() {
  const f = path.join(BACKEND, '.env');
  if (!fs.existsSync(f)) return null;
  const m = /^\s*DATABASE_URL\s*=\s*["']?([^"'\s]+)/m.exec(fs.readFileSync(f, 'utf8'));
  if (!m) return null;
  try { const u = new URL(m[1]); return `${u.hostname}:${u.port || 5432}`; } catch { return null; }
}

async function identity(url) {
  const c = new Client({ connectionString: url, options: '-c default_transaction_read_only=on' });
  await c.connect();
  try {
    const q = async s => (await c.query(s)).rows;
    const [id] = await q(`SELECT (SELECT system_identifier::text FROM pg_control_system()) AS system_identifier,
                                 extract(epoch FROM pg_postmaster_start_time())::bigint::text AS started_epoch,
                                 pg_postmaster_start_time() AS started_at, current_database() AS database,
                                 version() AS version, pg_is_in_recovery() AS in_recovery,
                                 current_setting('default_transaction_read_only') AS read_only`);
    const counts = await q(`SELECT (SELECT count(*) FROM tenant.restaurants)::int AS tenants,
                                   (SELECT count(*) FROM orders.orders)::int AS orders,
                                   (SELECT max(created_at) FROM orders.orders) AS latest_order_at,
                                   (SELECT count(*) FROM inventory.movements)::int AS inventory_movements`);
    const history = (await q(`SELECT version FROM platform.schema_migrations ORDER BY applied_at, id`)).map(r => r.version);
    return { ...id, ...counts[0], migrations: history, token: `${id.system_identifier}-${id.started_epoch}` };
  } finally { await c.end(); }
}

function run(script, argv = []) {
  return new Promise(resolve => {
    const env = { ...process.env, DATABASE_URL: TARGET, PGAPPNAME: APP_NAME, PGOPTIONS: '', NODE_ENV: 'test' };
    const child = spawn(process.execPath, [script, ...argv], { cwd: BACKEND, env });
    let out = '';
    child.stdout.on('data', d => { out += d; });
    child.stderr.on('data', d => { out += d; });
    child.on('close', code => resolve({ code, out: out.split('\n').filter(l => !l.startsWith('[db]')).join('\n') }));
  });
}

async function sampleLocks(stop) {
  const c = new Client({ connectionString: TARGET });
  await c.connect();
  const samples = [];
  try {
    while (!stop.done) {
      const r = await c.query(
        `SELECT pid, application_name, wait_event_type, wait_event, pg_blocking_pids(pid) AS blocked_by, left(query, 80) AS query
         FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid()
           AND (wait_event_type = 'Lock' OR cardinality(pg_blocking_pids(pid)) > 0)`);
      for (const row of r.rows) samples.push({ at: Date.now(), ...row });
      await new Promise(res => setTimeout(res, 25));
    }
  } finally { await c.end(); }
  return samples;
}

(async () => {
  if (!TARGET) { console.error('--target-url is required (never taken from DATABASE_URL or .env)'); process.exit(2); }
  const t = new URL(TARGET);
  const target = `${t.hostname}:${t.port || 5432}`;
  const prod = productionHostPort();
  if (prod && prod === target) { console.error(`REFUSED: target ${target} is the production host in backend/.env`); process.exit(2); }

  const id = await identity(TARGET);
  console.log(JSON.stringify({ target, production_host_in_env: prod, ...id }, null, 1));
  if (args.includes('--identify')) { console.log(`\nIdentity token: ${id.token}\nInspect the above, then re-run with --confirm-identity ${id.token}`); process.exit(0); }
  if (arg('--confirm-identity') !== id.token) {
    console.error(`REFUSED: --confirm-identity does not match this server (${id.token}). Run --identify and inspect first.`);
    process.exit(2);
  }

  fs.mkdirSync(OUT, { recursive: true });
  const report = { target, identity: id, started_at: new Date().toISOString(), steps: [] };
  const save = () => fs.writeFileSync(path.join(OUT, 'rehearsal-report.json'), JSON.stringify(report, null, 1));
  const step = async (name, script, argv, { expectCode = 0 } = {}) => {
    const t0 = Date.now();
    const r = await run(script, argv);
    const entry = { name, code: r.code, ms: Date.now() - t0, ok: r.code === expectCode, output: r.out.trim().split('\n').slice(-40) };
    report.steps.push(entry); save();
    console.log(`${entry.ok ? '✓' : '✗'} ${name}  (${entry.ms} ms)`);
    if (!entry.ok) { console.log(r.out); throw new Error(`step failed: ${name}`); }
    return r;
  };
  const f = n => path.join(OUT, n);

  try {
    await step('1. schema matches audited production catalog (STOP before any write if not)', 'db/scripts/schema-snapshot.js', ['--compare', AUDITED]);
    await step('2a. v29 --check', V29, ['--check']);
    await step('2b. schema snapshot (before)', 'db/scripts/schema-snapshot.js', ['--out', f('schema-before.json')]);
    await step('2c. data fingerprint (before)', 'db/scripts/data-fingerprint.js', ['--out', f('data-before.json')]);

    const stop = { done: false };
    const sampler = sampleLocks(stop);
    const migrate = await step('3. v29 apply', V29);
    stop.done = true;
    const samples = await sampler;
    report.v29 = {
      wall_ms: report.steps.at(-1).ms,
      lock_waits_by_migration: samples.filter(s => s.application_name === APP_NAME).length,
      sessions_blocked_by_others: samples.filter(s => s.application_name !== APP_NAME).length,
      samples: samples.slice(0, 50),
      statements: (migrate.out.match(/^\s+✓ /gm) || []).length,
    };
    save();

    await step('4a. verify-v29', 'db/scripts/verify-v29.js');
    await step('4b. data unchanged (allow v29 record + currency seed)', 'db/scripts/data-fingerprint.js',
      ['--compare', f('data-before.json'), '--allow-migration', 'v29', '--allow-seeded', 'platform.currencies']);
    await step('4c. schema == expected post-v29 catalog', 'db/scripts/schema-snapshot.js', ['--compare', EXPECTED_AFTER]);

    await step('5a. rollback --check', V29_DOWN, ['--check']);
    await step('5b. rollback', V29_DOWN);
    await step('5c. schema == before', 'db/scripts/schema-snapshot.js', ['--compare', f('schema-before.json')]);
    await step('5d. data == before', 'db/scripts/data-fingerprint.js', ['--compare', f('data-before.json')]);

    await step('6a. v29 re-apply', V29);
    await step('6b. verify-v29', 'db/scripts/verify-v29.js');
    await step('6c. schema == expected post-v29 catalog', 'db/scripts/schema-snapshot.js', ['--compare', EXPECTED_AFTER]);
    const again = await step('6d. v29 re-run is a no-op', V29);
    if (!/already recorded — nothing to do/.test(again.out)) throw new Error('v29 re-run was not a no-op');

    const c = new Client({ connectionString: TARGET });
    await c.connect();
    const rtts = [];
    for (let i = 0; i < 20; i++) { const s = process.hrtime.bigint(); await c.query('SELECT 1'); rtts.push(Number(process.hrtime.bigint() - s) / 1e6); }
    await c.end();
    rtts.sort((a, b) => a - b);
    report.latency = { median_ms: rtts[10], p90_ms: rtts[18] };
    report.lock_window_upper_bound_ms = report.v29.wall_ms;   // whole process incl. node start + preconditions
    report.result = 'PASS';
  } catch (err) {
    report.result = `FAIL: ${err.message}`;
    process.exitCode = 1;
  } finally {
    report.finished_at = new Date().toISOString();
    save();
    console.log(`\n${report.result} — report: ${path.join(OUT, 'rehearsal-report.json')}`);
  }
})().catch(err => { console.error(err.message); process.exit(1); });
