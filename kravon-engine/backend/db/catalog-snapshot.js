/**
 * CATALOG SNAPSHOT — catalog-snapshot.js
 * Normalised, order-stable description of the database schema: columns,
 * constraints, indexes, views and triggers for every application schema.
 *
 * Used by the test suite to prove two build paths produce identical schemas,
 * and by db/scripts/schema-snapshot.js to compare a real database against them.
 * Read-only — issues SELECTs against the system catalogs only.
 */

'use strict';

const APP_SCHEMAS = [
  'tenant', 'brand', 'menu', 'customer', 'orders', 'payments', 'dining', 'catering',
  'insights', 'platform', 'inventory', 'notifications', 'billing',
];

/**
 * snapshot(query) — `query(text, params)` must return `{ rows }` (pg client or pool).
 */
async function snapshot(query) {
  // Column position is deliberately excluded: production added several columns via
  // ALTER TABLE, so their ordinal differs from a fresh install with no behavioural effect.
  const columns = await query(
    `SELECT table_schema, table_name, column_name, data_type, udt_name,
            is_nullable, COALESCE(column_default, '') AS column_default
     FROM information_schema.columns WHERE table_schema = ANY($1)
     ORDER BY table_schema, table_name, column_name`, [APP_SCHEMAS]);
  const constraints = await query(
    `SELECT n.nspname AS schema, c.conrelid::regclass::text AS tbl, c.conname, c.contype,
            pg_get_constraintdef(c.oid) AS def
     FROM pg_constraint c JOIN pg_namespace n ON n.oid = c.connamespace
     WHERE n.nspname = ANY($1) AND c.contype <> 'n'   -- 'n' = PG18 named NOT NULL; covered by columns
     ORDER BY 1, 2, 3`, [APP_SCHEMAS]);
  const indexes = await query(
    `SELECT schemaname, tablename, indexname, indexdef FROM pg_indexes
     WHERE schemaname = ANY($1) ORDER BY 1, 2, 3`, [APP_SCHEMAS]);
  const views = await query(
    `SELECT schemaname, viewname, definition FROM pg_views
     WHERE schemaname = ANY($1) ORDER BY 1, 2`, [APP_SCHEMAS]);
  const triggers = await query(
    `SELECT event_object_schema, event_object_table, trigger_name, action_timing, event_manipulation
     FROM information_schema.triggers WHERE event_object_schema = ANY($1)
     ORDER BY 1, 2, 3, 5`, [APP_SCHEMAS]);
  const enums = await query(
    `SELECT n.nspname AS schema, t.typname,
            string_agg(e.enumlabel, ',' ORDER BY e.enumsortorder) AS labels
     FROM pg_type t JOIN pg_enum e ON e.enumtypid = t.oid JOIN pg_namespace n ON n.oid = t.typnamespace
     WHERE n.nspname = ANY($1) OR n.nspname = 'public'
     GROUP BY 1, 2 ORDER BY 1, 2`, [APP_SCHEMAS]);
  return {
    columns: columns.rows, constraints: constraints.rows, indexes: indexes.rows,
    views: views.rows, triggers: triggers.rows, enums: enums.rows,
  };
}

/**
 * diff(a, b) — lines present in only one snapshot, per section.
 */
function diff(a, b) {
  const out = {};
  for (const section of Object.keys(a)) {
    const key = r => JSON.stringify(r);
    const as = new Set(a[section].map(key));
    const bs = new Set(b[section].map(key));
    const onlyA = [...as].filter(x => !bs.has(x));
    const onlyB = [...bs].filter(x => !as.has(x));
    if (onlyA.length || onlyB.length) out[section] = { onlyA, onlyB };
  }
  return out;
}

module.exports = { snapshot, diff, APP_SCHEMAS };
