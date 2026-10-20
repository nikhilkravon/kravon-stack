/**
 * SCRIPT — schema-snapshot.js
 * Writes a normalised catalog snapshot of DATABASE_URL to a JSON file, or
 * compares the database against an existing snapshot.
 *
 * Strictly read-only: the session is opened with default_transaction_read_only=on
 * and the script refuses to continue if the server does not confirm it.
 *
 * Usage:
 *   node db/scripts/schema-snapshot.js --out before.json
 *   node db/scripts/schema-snapshot.js --compare expected.json   # exit 1 on any difference
 */

'use strict';

process.env.PGOPTIONS = `${process.env.PGOPTIONS || ''} -c default_transaction_read_only=on`.trim();
require('dotenv').config({ path: require('path').join(__dirname, '../../.env') });

const fs = require('fs');
const { getClient } = require('../pool');
const { snapshot, diff } = require('../catalog-snapshot');

const arg = name => { const i = process.argv.indexOf(name); return i > -1 ? process.argv[i + 1] : null; };

(async () => {
  const out = arg('--out'); const compare = arg('--compare');
  if (!out && !compare) { console.error('Usage: --out <file> | --compare <file>'); process.exit(2); }

  const client = await getClient();
  try {
    const ro = await client.query('SHOW default_transaction_read_only');
    if (ro.rows[0].default_transaction_read_only !== 'on') throw new Error('session is not read-only — refusing to continue');
    await client.query('BEGIN READ ONLY');
    const snap = await snapshot((text, params) => client.query(text, params));
    await client.query('ROLLBACK');

    if (out) {
      fs.writeFileSync(out, JSON.stringify(snap, null, 1));
      console.log(`Snapshot written: ${out}`);
    }
    if (compare) {
      const d = diff(JSON.parse(fs.readFileSync(compare, 'utf8')), snap);
      if (!Object.keys(d).length) { console.log('Schema matches snapshot.'); }
      else { console.log(JSON.stringify(d, null, 1)); process.exitCode = 1; }
    }
  } finally {
    client.release();
    process.exit(process.exitCode || 0);
  }
})().catch(err => { console.error(err.message); process.exit(1); });
