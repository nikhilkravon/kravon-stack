/**
 * Isolated end-to-end run: local PostgreSQL + local backend + local frontend +
 * the Playwright suite in kravon-engine/tests. Nothing leaves the machine:
 *
 *   - Database: a fresh test database on a LOCAL server (TEST_PG_ADMIN_URL, 127.0.0.1 only),
 *     built from the repo's schema chain and seeds, plus test-only tenants/logins.
 *   - Credentials: servers start from a minimal environment; every key named in
 *     backend/.env is set to an empty string first, so dotenv cannot load real secrets.
 *   - Network: both servers and all seed scripts run with test/e2e/block-egress.js,
 *     which refuses every non-loopback TCP connection (WhatsApp, Resend, Razorpay,
 *     webhooks, S3). Attempts are logged and reported.
 *
 * Usage:
 *   TEST_PG_ADMIN_URL=postgres://postgres@127.0.0.1:55417/postgres \
 *     node test/e2e/run-isolated-e2e.js [--with-v29] [--no-rate-limits] [--grep <pattern>] [--project <name>] --out <dir>
 */

'use strict';

const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { spawn } = require('child_process');
const bcrypt = require('bcryptjs');

const { startDatabase, buildFresh, mustMigrate, BACKEND } = require('../helpers/db');

const args = process.argv.slice(2);
const arg = n => { const i = args.indexOf(n); return i > -1 ? args[i + 1] : null; };
const WITH_V29 = args.includes('--with-v29');
const OUT = path.resolve(arg('--out') || path.join(require('os').tmpdir(), `kravon-e2e-${Date.now()}`));
const ENGINE = path.join(BACKEND, '..');
const BLOCK = path.join(__dirname, 'block-egress.js');
const NO_LIMITS = args.includes('--no-rate-limits');   // test double: see disable-rate-limits.js
const LIMITS_OFF = path.join(__dirname, 'disable-rate-limits.js');
const API_PORT = 3100, WEB_PORT = 8100;
const API = `http://127.0.0.1:${API_PORT}`, WEB = `http://127.0.0.1:${WEB_PORT}`;
const PASSWORD = 'E2e-Only-Pass-2026';

// Test-only identities (never production data).
const TENANTS = {
  'royal-tandoor':   { email: 'admin@royaltandoor.in', password: 'RoyalT@2026' },   // from db/seeds/royal-tandoor.js
  'cafe-bodhi-tree': { email: 'e2e-owner@cafe-bodhi-tree.test', password: PASSWORD },
  'spice-of-india':  { email: 'e2e-owner@spice-of-india.test',  password: PASSWORD },
  'avartana':        { email: 'e2e-owner@avartana.test',        password: PASSWORD },
};

if (!process.env.TEST_PG_ADMIN_URL) { console.error('TEST_PG_ADMIN_URL (a local PostgreSQL) is required'); process.exit(2); }
fs.mkdirSync(OUT, { recursive: true });
const EGRESS_LOG = path.join(OUT, 'egress-blocked.jsonl');
fs.writeFileSync(EGRESS_LOG, '');
const log = (...a) => { const line = a.join(' '); console.log(line); fs.appendFileSync(path.join(OUT, 'run.log'), line + '\n'); };

function cleanEnv(extra) {
  const keep = ['PATH', 'Path', 'SystemRoot', 'SYSTEMROOT', 'TEMP', 'TMP', 'USERPROFILE', 'HOME', 'APPDATA',
    'LOCALAPPDATA', 'ComSpec', 'PATHEXT', 'WINDIR', 'PROGRAMDATA', 'ProgramFiles', 'ProgramFiles(x86)', 'PLAYWRIGHT_BROWSERS_PATH'];
  const env = {};
  for (const k of keep) if (process.env[k] !== undefined) env[k] = process.env[k];
  // Blank every key backend/.env defines, so dotenv (which never overrides) loads nothing real.
  const dotenvFile = path.join(BACKEND, '.env');
  if (fs.existsSync(dotenvFile)) {
    for (const line of fs.readFileSync(dotenvFile, 'utf8').split(/\r?\n/)) {
      const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/.exec(line);
      if (m) env[m[1]] = '';
    }
  }
  return { ...env, EGRESS_LOG, ...extra };
}

function spawnLogged(name, cmd, argv, opts) {
  const child = spawn(cmd, argv, { ...opts, shell: false });
  const file = fs.createWriteStream(path.join(OUT, `${name}.log`));
  child.stdout.pipe(file); child.stderr.pipe(file);
  return child;
}
function waitExit(child) { return new Promise(r => child.on('close', code => r(code))); }
async function runNode(name, script, argv, env, cwd = BACKEND) {
  const code = await waitExit(spawnLogged(name, process.execPath, ['-r', BLOCK, script, ...argv], { cwd, env }));
  if (code !== 0) throw new Error(`${name} exited ${code} — see ${path.join(OUT, name + '.log')}`);
}
async function waitHttp(url, ms = 60000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    try { const r = await fetch(url); if (r.status < 500) return r.status; } catch { /* starting */ }
    await new Promise(r => setTimeout(r, 500));
  }
  throw new Error(`timeout waiting for ${url}`);
}

(async () => {
  const procs = [];
  let db;
  try {
    db = await startDatabase();
    log(`database: ${db.dbName} on ${new URL(db.url).host} (local)`);
    await buildFresh(db);                                         // v20 SQL + v21 … v28
    const dbEnv = cleanEnv({ DATABASE_URL: db.url, NODE_ENV: 'test', FRONTEND_URL: WEB });

    // db/seeds/spice-of-india.js is not used: it targets the pre-v10 unqualified
    // `restaurants` table and fails on the current schema ("relation does not exist").
    for (const seed of ['royal-tandoor.js', 'royal-tandoor-menu.js', 'cafe-bodhi-tree.js', 'cafe-bodhi-tree-menu.js']) {
      await runNode(`seed-${seed}`, path.join('db', 'seeds', seed), [], dbEnv);
      log(`seeded ${seed}`);
    }

    // Test-only additions: spice-of-india + avartana tenants, an owner login per tenant, dine-in tables for royal-tandoor.
    await db.query(`INSERT INTO tenant.restaurants (slug, name, plan, has_presence, has_orders, settings) VALUES
                      ('spice-of-india', 'Spice of India', 'growth', TRUE, TRUE, '{"currency":"INR","timezone":"Asia/Kolkata"}'),
                      ('avartana', 'Avartana', 'starter', TRUE, FALSE, '{}')
                    ON CONFLICT (slug) DO NOTHING`);
    await db.query(`INSERT INTO tenant.locations (tenant_id, name)
                    SELECT r.id, r.name || ' main' FROM tenant.restaurants r
                    WHERE NOT EXISTS (SELECT 1 FROM tenant.locations l WHERE l.tenant_id = r.id AND l.deleted_at IS NULL)`);
    await mustMigrate(db, 'v22-seed-roles.js');                   // system roles for every tenant
    for (const [slug, { email, password }] of Object.entries(TENANTS)) {
      if (slug === 'royal-tandoor') continue;                     // seeded with its own owner
      const hash = await bcrypt.hash(password, 10);
      await db.query(
        `WITH t AS (SELECT id FROM tenant.restaurants WHERE slug = $1),
              s AS (INSERT INTO tenant.staff (tenant_id, name, email, password_hash, is_active)
                    SELECT id, 'E2E Owner', $2, $3, TRUE FROM t
                    ON CONFLICT DO NOTHING RETURNING id, tenant_id)
         INSERT INTO tenant.staff_roles (tenant_id, staff_id, role_id)
         SELECT s.tenant_id, s.id, r.id FROM s JOIN tenant.roles r ON r.tenant_id = s.tenant_id AND r.name = 'owner'`,
        [slug, email, hash]);
    }
    await db.query(
      `INSERT INTO dining.tables (tenant_id, location_id, name, capacity)
       SELECT r.id, l.id, 'T' || g, 4 FROM tenant.restaurants r
       JOIN tenant.locations l ON l.tenant_id = r.id AND l.deleted_at IS NULL
       CROSS JOIN generate_series(1, 8) g
       WHERE r.slug = 'royal-tandoor'
         AND NOT EXISTS (SELECT 1 FROM dining.tables t WHERE t.tenant_id = r.id)`);
    log('test tenants, logins and tables ready');

    if (WITH_V29) { await mustMigrate(db, 'v29-inventory-purchasing-expand.js'); log('applied v29'); }
    const inventoryOn = (await db.query(`SELECT count(*)::int AS n FROM tenant.restaurants WHERE has_inventory`)).rows[0].n;
    log(`tenants with inventory enabled: ${inventoryOn}`);
    log(`rate limiters: ${NO_LIMITS ? 'REPLACED by pass-through test double' : 'production defaults'}`);

    // ── Servers ──────────────────────────────────────────────────────────
    const secrets = {
      JWT_SECRET: crypto.randomBytes(32).toString('hex'),
      ENCRYPTION_KEY: crypto.randomBytes(32).toString('hex'),
      ADMIN_API_KEY: crypto.randomBytes(16).toString('hex'),
      RAZORPAY_WEBHOOK_SECRET: crypto.randomBytes(16).toString('hex'),
    };
    procs.push(spawnLogged('backend', process.execPath, ['-r', BLOCK, ...(NO_LIMITS ? ['-r', LIMITS_OFF] : []), 'server.js'], {
      cwd: BACKEND,
      env: cleanEnv({ ...secrets, DATABASE_URL: db.url, NODE_ENV: 'test', PORT: String(API_PORT),
        KRAVON_FRONTEND_URL: WEB, APP_BASE_URL: WEB, ALLOWED_ORIGINS: `${WEB},http://localhost:${WEB_PORT}` }),
    }));
    procs.push(spawnLogged('frontend', process.execPath, ['-r', BLOCK, 'server.js'], {
      cwd: path.join(ENGINE, 'frontend'),
      env: cleanEnv({ PORT: String(WEB_PORT), BACKEND_URL: API, FRONTEND_URL: WEB, DEV_NO_CACHE: '1' }),
    }));
    log(`backend /health → ${await waitHttp(`${API}/health`)}`);
    log(`frontend / → ${await waitHttp(`${WEB}/`)}`);

    // ── Smoke: /config, dashboard login, tenant lookup — all four tenants ─
    const smoke = [];
    for (const [slug, { email, password }] of Object.entries(TENANTS)) {
      const cfg = await fetch(`${API}/v1/restaurants/${slug}/config`);
      const cfgBody = await cfg.json().catch(() => ({}));
      const login = await fetch(`${API}/v1/auth/login`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ slug, email, password }),
      });
      const loginBody = await login.json().catch(() => ({}));
      const dash = await fetch(`${WEB}/dashboard/?slug=${slug}`);
      const inv = loginBody.accessToken
        ? await fetch(`${API}/v1/restaurants/${slug}/inventory`, { headers: { authorization: `Bearer ${loginBody.accessToken}` } })
        : null;
      smoke.push({ slug, config: cfg.status, config_slug: cfgBody?.config?.slug ?? cfgBody?.slug ?? null,
        login: login.status, has_token: Boolean(loginBody.accessToken), dashboard_page: dash.status,
        inventory_api: inv ? inv.status : null });
    }
    const unknown = await fetch(`${API}/v1/restaurants/no-such-restaurant/config`);
    smoke.push({ slug: 'no-such-restaurant', config: unknown.status });
    fs.writeFileSync(path.join(OUT, 'smoke.json'), JSON.stringify(smoke, null, 1));
    for (const s of smoke) log('smoke', JSON.stringify(s));

    // ── Playwright ───────────────────────────────────────────────────────
    // list = live progress; json = machine-readable results. --output keeps traces/videos out of the repo.
    const pwArgs = ['playwright', 'test', '--reporter=list,json', '--output', path.join(OUT, 'test-results')];
    if (arg('--grep')) pwArgs.push('--grep', arg('--grep'));
    if (arg('--project')) pwArgs.push('--project', arg('--project'));
    const pw = spawn(process.platform === 'win32' ? 'npx.cmd' : 'npx', pwArgs, {
      cwd: path.join(ENGINE, 'tests'), shell: process.platform === 'win32',
      env: { ...process.env, KRAVON_FRONTEND_URL: WEB, KRAVON_API_URL: API, KRAVON_SLUG: 'royal-tandoor',
        KRAVON_STAFF_EMAIL: TENANTS['royal-tandoor'].email, KRAVON_STAFF_PASSWORD: TENANTS['royal-tandoor'].password,
        DATABASE_URL: '', CI: '1', PLAYWRIGHT_JSON_OUTPUT_NAME: path.join(OUT, 'playwright.json') },
    });
    pw.stdout.pipe(fs.createWriteStream(path.join(OUT, 'playwright.log')));
    pw.stderr.pipe(fs.createWriteStream(path.join(OUT, 'playwright.stderr.log')));
    const pwCode = await waitExit(pw);
    log(`playwright exit code ${pwCode}`);

    const blocked = fs.readFileSync(EGRESS_LOG, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse);
    const hosts = [...new Set(blocked.map(b => `${b.host}:${b.port}`))];
    log(`egress attempts blocked: ${blocked.length} ${hosts.length ? '→ ' + hosts.join(', ') : ''}`);
  } catch (err) {
    log('E2E RUN ERROR:', err.message);
    process.exitCode = 1;
  } finally {
    for (const p of procs) p.kill();
    if (db && !args.includes('--keep')) await db.stop();
    log(`artifacts: ${OUT}`);
  }
})();
