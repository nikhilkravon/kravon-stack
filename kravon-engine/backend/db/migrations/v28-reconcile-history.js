/**
 * MIGRATION — v28-reconcile-history.js
 * Reconciles platform.schema_migrations with what is actually in the database.
 * Makes NO schema or data changes — it only records history it can prove.
 *
 * Background (2026-10-21 audit):
 *   - v22-seed-roles.js and v22-session-billing.js both recorded version 'v22',
 *     so neither appears in production history. Session billing now records 'v22b'.
 *   - v21-indexes.js was never run in production (2 of its 16 indexes exist,
 *     both of which v20 also creates). It records itself when run — v28 only
 *     checks that it has been.
 *
 * Every check must pass or NOTHING is recorded (single transaction, ROLLBACK on
 * any failure). A failed check is reported with the exact missing objects; it
 * is never papered over.
 *
 * Usage:
 *   node db/migrations/v28-reconcile-history.js --check   # read-only report, writes nothing
 *   node db/migrations/v28-reconcile-history.js           # record v22, v22b, v28 if all checks pass
 */

'use strict';

require('dotenv').config({ path: require('path').join(__dirname, '../../.env') });

const { getClient } = require('../pool');

const CHECK_ONLY = process.argv.includes('--check');

const REQUIRED_RECORDED = ['v20', 'v21', 'v23', 'v24', 'v25', 'v26', 'v27'];

const V21_INDEXES = [
  'idx_orders_tenant_status_time', 'idx_orders_tenant_channel_time', 'idx_order_items_order',
  'idx_leads_tenant_status_time', 'idx_customers_tenant_time', 'idx_orders_customer_tenant',
  'idx_orders_session', 'idx_sessions_table_open', 'idx_reservations_tenant_status_time',
  'idx_reviews_tenant_time', 'idx_notifications_tenant_expires', 'idx_audit_log_actor_type',
  'idx_export_jobs_status', 'idx_cdr_status', 'idx_staff_tenant_active', 'idx_menu_items_available',
];

// Must match SYSTEM_ROLES in v22-seed-roles.js.
const SYSTEM_ROLES = ['owner', 'manager', 'cashier', 'kitchen', 'host', 'catering'];

const SESSION_BILLING_COLUMNS = [
  'bill_owner_name', 'bill_owner_phone', 'bill_requested_at', 'bill_requested_by', 'session_status',
];

/* ── Checks — each returns a list of problems (empty = pass) ─────────────── */

async function checkRecorded(client) {
  const res = await client.query(
    `SELECT version, name FROM platform.schema_migrations WHERE version = ANY($1) OR version IN ('v22', 'v22b')`,
    [REQUIRED_RECORDED]
  );
  const recorded = new Map(res.rows.map(r => [r.version, r.name]));
  const problems = REQUIRED_RECORDED
    .filter(v => !recorded.has(v))
    .map(v => `${v} is not recorded in platform.schema_migrations${v === 'v21' ? ' — run db/migrations/v21-indexes.js first' : ''}`);
  // A pre-fix database may hold 'v22' written by session-billing — that row does
  // not prove the roles were seeded, so it must be reconciled by hand.
  if (recorded.has('v22') && recorded.get('v22') !== 'seed-system-roles') {
    problems.push(`'v22' is recorded as '${recorded.get('v22')}', not 'seed-system-roles' — reconcile manually`);
  }
  return problems;
}

async function checkV21Indexes(client) {
  const res = await client.query(`SELECT indexname FROM pg_indexes WHERE indexname = ANY($1)`, [V21_INDEXES]);
  const present = new Set(res.rows.map(r => r.indexname));
  return V21_INDEXES.filter(n => !present.has(n)).map(n => `v21 index missing: ${n}`);
}

async function checkOutboxShape(client) {
  const problems = [];
  const cols = await client.query(
    `SELECT column_name, is_nullable FROM information_schema.columns
     WHERE table_schema = 'platform' AND table_name = 'event_outbox'`
  );
  const byName = new Map(cols.rows.map(r => [r.column_name, r.is_nullable]));
  for (const c of ['attempts', 'last_error', 'delivered_at', 'next_attempt_at']) {
    if (!byName.has(c)) problems.push(`platform.event_outbox.${c} missing`);
  }
  for (const c of ['aggregate_type', 'aggregate_id']) {
    if (byName.get(c) === 'NO') problems.push(`platform.event_outbox.${c} is NOT NULL — outbox.js inserts without it`);
  }
  const idx = await client.query(`SELECT 1 FROM pg_indexes WHERE schemaname = 'platform' AND indexname = 'idx_event_outbox_poll'`);
  if (!idx.rows.length) problems.push('index platform.idx_event_outbox_poll missing');
  return problems;
}

async function checkSeedRoles(client) {
  const res = await client.query(
    `SELECT r.slug,
            ARRAY(SELECT unnest($1::text[]) EXCEPT
                  SELECT ro.name FROM tenant.roles ro
                  WHERE ro.tenant_id = r.id AND ro.is_system_role AND ro.deleted_at IS NULL) AS missing
     FROM tenant.restaurants r
     WHERE r.deleted_at IS NULL
     ORDER BY r.slug`,
    [SYSTEM_ROLES]
  );
  return res.rows
    .filter(r => r.missing.length)
    .map(r => `v22 seed-roles not applied for tenant '${r.slug}' — missing system roles: ${r.missing.sort().join(', ')}`);
}

async function checkSessionBilling(client) {
  const problems = [];
  const cols = await client.query(
    `SELECT column_name FROM information_schema.columns
     WHERE table_schema = 'dining' AND table_name = 'sessions' AND column_name = ANY($1)`,
    [SESSION_BILLING_COLUMNS]
  );
  const present = new Set(cols.rows.map(r => r.column_name));
  for (const c of SESSION_BILLING_COLUMNS) if (!present.has(c)) problems.push(`dining.sessions.${c} missing`);
  const chk = await client.query(
    `SELECT 1 FROM pg_constraint
     WHERE conrelid = 'dining.sessions'::regclass AND contype = 'c'
       AND pg_get_constraintdef(oid) LIKE '%session_status%'`
  );
  if (!chk.rows.length) problems.push('dining.sessions session_status CHECK constraint missing');
  const idx = await client.query(`SELECT 1 FROM pg_indexes WHERE schemaname = 'dining' AND indexname = 'idx_sessions_bill_requested'`);
  if (!idx.rows.length) problems.push('index dining.idx_sessions_bill_requested missing');
  return problems;
}

const CHECKS = [
  ['migration history (v20, v21, v23–v27 recorded)', checkRecorded],
  ['v21 performance indexes present',                checkV21Indexes],
  ['event_outbox matches the poller',                checkOutboxShape],
  ['v22 seed-roles applied to every tenant',         checkSeedRoles],
  ['v22b session-billing columns present',           checkSessionBilling],
];

(async () => {
  console.log(`Running V28 (reconcile migration history)${CHECK_ONLY ? ' — CHECK ONLY, no writes' : ''}...\n`);

  const client = await getClient();
  let failed = false;

  try {
    await client.query(CHECK_ONLY ? 'BEGIN READ ONLY' : 'BEGIN');

    for (const [label, fn] of CHECKS) {
      const problems = await fn(client);
      if (problems.length) {
        failed = true;
        console.error(`  ✗ ${label}`);
        for (const p of problems) console.error(`      - ${p}`);
      } else {
        console.log(`  ✓ ${label}`);
      }
    }

    if (failed || CHECK_ONLY) {
      await client.query('ROLLBACK');
      console.log(failed
        ? '\nV28 checks FAILED — nothing recorded.'
        : '\nAll checks passed. Check-only mode — nothing recorded.');
      client.release();
      process.exit(failed ? 1 : 0);
    }

    await client.query(
      `INSERT INTO platform.schema_migrations (version, name) VALUES
         ('v22',  'seed-system-roles'),
         ('v22b', 'session-billing'),
         ('v28',  'reconcile-history')
       ON CONFLICT (version) DO NOTHING`
    );
    await client.query('COMMIT');
    console.log('\n  ✓ Recorded v22, v22b, v28 in platform.schema_migrations');

  } catch (err) {
    await client.query('ROLLBACK');
    console.error('\nV28 FAILED — rolled back, nothing recorded.');
    console.error(err.message);
    client.release();
    process.exit(1);
  }

  client.release();
  console.log('\nV28 complete.');
  process.exit(0);
})();
