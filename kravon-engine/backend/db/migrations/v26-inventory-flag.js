/**
 * MIGRATION — v26-inventory-flag.js
 * Adds the has_inventory feature flag column, gating the new manual stock
 * tracking module (domains/inventory/, api/routes/inventory.js).
 *
 * Follows the same pattern as has_tables/has_orders/has_catering/has_insights
 * on tenant.restaurants — resolveRestaurant (api/middleware/tenant.js) reads
 * tenant.feature_flags first with this column as fallback (see buildTenant()).
 *
 * All steps are idempotent — safe to re-run.
 * Usage: node db/migrations/v26-inventory-flag.js
 */

'use strict';

require('dotenv').config({ path: require('path').join(__dirname, '../../.env') });

const { getClient } = require('../pool');

const STEPS = [

  ['restaurants: add has_inventory flag',
    `ALTER TABLE tenant.restaurants
     ADD COLUMN IF NOT EXISTS has_inventory BOOLEAN NOT NULL DEFAULT FALSE`],

];

(async () => {
  console.log('Running V26 migration (inventory flag)...\n');

  const client = await getClient();

  try {
    await client.query('BEGIN');

    for (const [label, sql] of STEPS) {
      try {
        await client.query(sql);
        console.log(`  ✓ ${label}`);
      } catch (err) {
        console.error(`  ✗ ${label}`);
        console.error(`    ${err.message}`);
        throw err;
      }
    }

    await client.query('COMMIT');
    console.log('\n  ✓ All steps applied.\n');

  } catch (err) {
    await client.query('ROLLBACK');
    console.error('\nV26 migration FAILED — rolled back.');
    console.error(err.message);
    client.release();
    process.exit(1);
  }

  try {
    await client.query(
      `INSERT INTO platform.schema_migrations (version, name)
       VALUES ('v26', 'inventory-flag')
       ON CONFLICT (version) DO NOTHING`
    );
    console.log('  ✓ Recorded in platform.schema_migrations');
  } catch (err) {
    console.warn('  ! Could not record in schema_migrations:', err.message);
  }

  client.release();
  console.log('\nV26 complete.');
  process.exit(0);
})();
