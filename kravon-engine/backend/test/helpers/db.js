/**
 * TEST DB — in-process PostgreSQL (PGlite) exposed over the wire protocol, so
 * the real migration scripts and db/pool.js connect to it unmodified.
 *
 * Safety: migrations run as child processes with DATABASE_URL forced to
 * 127.0.0.1. dotenv never overrides an existing variable, so backend/.env
 * cannot redirect them to a real database. assertLocal() double-checks.
 *
 * NOTE: PGlite 0.5.8 is PostgreSQL 18; production is 17. Tests prove logic and
 * migration ordering, not version-specific syntax — see the production plan.
 */

'use strict';

const path = require('path');
const fs   = require('fs');
const net  = require('net');
const { spawn } = require('child_process');

const BACKEND = path.join(__dirname, '..', '..');
const MIGRATIONS = path.join(BACKEND, 'db', 'migrations');
const FIXTURES = path.join(__dirname, '..', 'fixtures');

async function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => { const { port } = srv.address(); srv.close(() => resolve(port)); });
    srv.on('error', reject);
  });
}

function assertLocal(url) {
  const host = new URL(url).hostname;
  if (host !== '127.0.0.1') throw new Error(`refusing to run tests against non-local database host ${host}`);
}

/**
 * startDatabase({ from }) — new empty database, or a clone of `from` (a PGlite instance).
 */
async function startDatabase({ from } = {}) {
  const { PGlite } = await import('@electric-sql/pglite');
  const { pg_trgm } = await import('@electric-sql/pglite/contrib/pg_trgm');
  const { pgcrypto } = await import('@electric-sql/pglite/contrib/pgcrypto');
  const { PGLiteSocketServer } = await import('@electric-sql/pglite-socket');

  const pglite = from ? await from.clone() : await PGlite.create({ extensions: { pg_trgm, pgcrypto } });
  const port = await freePort();
  const server = new PGLiteSocketServer({ db: pglite, port, host: '127.0.0.1', maxConnections: 20 });
  await server.start();
  const url = `postgres://postgres@127.0.0.1:${port}/postgres`;
  assertLocal(url);

  return {
    pglite,
    url,
    exec:  sql => pglite.exec(sql),
    query: (sql, params) => pglite.query(sql, params),
    execFile: file => pglite.exec(fs.readFileSync(file, 'utf8')),

    /** run(script, args) → { code, output } — a repo script, as an operator would run it. */
    run(script, args = []) {
      return new Promise(resolve => {
        const child = spawn(process.execPath, [script, ...args], {
          cwd: BACKEND,
          env: { ...process.env, DATABASE_URL: url, NODE_ENV: 'test', PGOPTIONS: '' },
        });
        let output = '';
        child.stdout.on('data', d => { output += d; });
        child.stderr.on('data', d => { output += d; });
        child.on('close', code => resolve({ code, output }));
      });
    },
    migrate(name, args) { return this.run(path.join(MIGRATIONS, name), args); },

    async stop() { await server.stop(); await pglite.close(); },
  };
}

async function mustMigrate(db, name, args) {
  const r = await db.migrate(name, args);
  if (r.code !== 0) throw new Error(`${name} failed:\n${r.output.split('\n').filter(l => /✗|FAIL|rror/.test(l)).join('\n')}`);
  return r;
}

const SCHEMA_SQL = path.join(BACKEND, 'db', 'kravon_schema_v20.sql');

/** Fresh install, exactly as documented in kravon_schema_v20.sql. */
async function buildFresh(db, { through = 'v28-reconcile-history.js' } = {}) {
  await db.execFile(SCHEMA_SQL);
  const chain = [
    'v21-indexes.js', 'v22-seed-roles.js', 'v22-session-billing.js',
    'v23-order-idempotency.js', 'v24-settlement-engine.js', 'v25-payment-corrections.js',
    'v26-inventory-flag.js', 'v27-inventory-costing.js', 'v28-reconcile-history.js',
  ];
  for (const m of chain.slice(0, chain.indexOf(through) + 1)) await mustMigrate(db, m);
}

/**
 * Production history as established by the 2026-10-21 read-only audit:
 *   v20 (pre-fix outbox) → v22-session-billing (unrecorded) → outbox hot-fix → v23 … v27
 *   → aggregate_* made nullable by hand. v21 and v22-seed-roles never recorded.
 */
async function buildProductionShaped(db) {
  await db.execFile(SCHEMA_SQL);
  await db.execFile(path.join(FIXTURES, 'production-history', '01-pre-v23-outbox-and-indexes.sql'));
  await mustMigrate(db, 'v22-session-billing.js');
  await db.exec(`DELETE FROM platform.schema_migrations WHERE version IN ('v22', 'v22b')`);
  await db.execFile(path.join(FIXTURES, 'production-history', '02-outbox-hotfix.sql'));
  for (const m of ['v23-order-idempotency.js', 'v24-settlement-engine.js', 'v25-payment-corrections.js',
                   'v26-inventory-flag.js', 'v27-inventory-costing.js']) await mustMigrate(db, m);
  await db.execFile(path.join(FIXTURES, 'production-history', '03-manual-outbox-nullability.sql'));
}

module.exports = { startDatabase, buildFresh, buildProductionShaped, mustMigrate, FIXTURES, BACKEND };
