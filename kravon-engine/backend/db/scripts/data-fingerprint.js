/**
 * SCRIPT — data-fingerprint.js
 * Row counts for every application table, content hashes of pre-existing
 * inventory/tenant columns, and inventory balances — before vs after a migration.
 *
 * Strictly read-only (session forced read-only; refuses otherwise). Outputs
 * hashes and counts only — no row contents leave the database.
 *
 * Usage:
 *   node db/scripts/data-fingerprint.js --out before.json
 *   node db/scripts/data-fingerprint.js --compare before.json --allow-migration v29 --allow-seeded platform.currencies
 *     exit 0 = every pre-existing row/value/balance unchanged; tables that did not
 *     exist before must be empty unless named in --allow-seeded.
 */

'use strict';

process.env.PGOPTIONS = `${process.env.PGOPTIONS || ''} -c default_transaction_read_only=on`.trim();
require('dotenv').config({ path: require('path').join(__dirname, '../../.env') });

const fs = require('fs');
const { getClient } = require('../pool');
const { fingerprint } = require('../data-fingerprint');

const args = process.argv.slice(2);
const arg = n => { const i = args.indexOf(n); return i > -1 ? args[i + 1] : null; };
const all = n => args.flatMap((a, i) => (a === n ? [args[i + 1]] : []));

function compare(before, after, allowMigration, allowSeeded) {
  const problems = [];
  for (const [t, h] of Object.entries(before.hashes)) if (after.hashes[t] !== h) problems.push(`content changed: ${t}`);
  if (JSON.stringify(before.balances) !== JSON.stringify(after.balances)) problems.push('inventory balances changed');
  for (const [t, n] of Object.entries(before.counts)) {
    const expected = t === 'platform.schema_migrations' && allowMigration ? n + 1 : n;
    if (after.counts[t] !== expected) problems.push(`row count ${t}: before ${n}, after ${after.counts[t]}, expected ${expected}`);
  }
  for (const [t, n] of Object.entries(after.counts)) {
    if (!(t in before.counts) && n > 0 && !allowSeeded.includes(t)) problems.push(`new table ${t} has ${n} rows`);
  }
  return problems;
}

(async () => {
  const out = arg('--out'); const cmp = arg('--compare');
  if (!out && !cmp) { console.error('Usage: --out <file> | --compare <file> [--allow-migration vNN] [--allow-seeded schema.table]…'); process.exit(2); }
  const client = await getClient();
  try {
    const ro = await client.query('SHOW default_transaction_read_only');
    if (ro.rows[0].default_transaction_read_only !== 'on') throw new Error('session is not read-only — refusing to continue');
    await client.query('BEGIN READ ONLY');
    const fp = await fingerprint({ query: (t, p) => client.query(t, p) });
    if (cmp && arg('--allow-migration')) {
      const v = await client.query(`SELECT 1 FROM platform.schema_migrations WHERE version = $1`, [arg('--allow-migration')]);
      if (!v.rows.length) throw new Error(`${arg('--allow-migration')} is not recorded`);
    }
    await client.query('ROLLBACK');
    if (out) { fs.writeFileSync(out, JSON.stringify(fp, null, 1)); console.log(`Fingerprint written: ${out}`); }
    if (cmp) {
      const problems = compare(JSON.parse(fs.readFileSync(cmp, 'utf8')), fp, arg('--allow-migration'), all('--allow-seeded'));
      if (problems.length) { for (const p of problems) console.log(`  ✗ ${p}`); process.exitCode = 1; }
      else console.log('  ✓ All pre-existing data, balances and row counts unchanged.');
    }
  } finally {
    client.release();
  }
  process.exit(process.exitCode || 0);
})().catch(err => { console.error(err.message); process.exit(1); });
