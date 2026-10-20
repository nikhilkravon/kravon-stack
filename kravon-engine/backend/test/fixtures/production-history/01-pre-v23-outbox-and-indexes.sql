-- Reproduces production's pre-v23 state on top of kravon_schema_v20.sql.
-- Source: read-only catalog comparison of production vs a fresh install, 2026-10-21.
-- Production was built from the archived v9–v19 chain + v20-foundation.js, not from
-- kravon_schema_v20.sql, which is why these differences exist.

-- 1. event_outbox as originally defined in v20 (before the hot-fix columns).
DROP INDEX platform.idx_event_outbox_poll;
ALTER TABLE platform.event_outbox
  DROP COLUMN attempts, DROP COLUMN last_error, DROP COLUMN delivered_at, DROP COLUMN next_attempt_at,
  ALTER COLUMN aggregate_type SET NOT NULL,
  ALTER COLUMN aggregate_id   SET NOT NULL;

-- 2. v21 was never run: 14 of its 16 indexes are absent (idx_order_items_order and
--    idx_sessions_table_open exist because v20-foundation created them).
DROP INDEX orders.idx_orders_tenant_status_time;
DROP INDEX orders.idx_orders_tenant_channel_time;
DROP INDEX orders.idx_orders_customer_tenant;
DROP INDEX orders.idx_orders_session;
DROP INDEX catering.idx_leads_tenant_status_time;
DROP INDEX customer.idx_customers_tenant_time;
DROP INDEX dining.idx_reservations_tenant_status_time;
DROP INDEX dining.idx_reviews_tenant_time;
DROP INDEX IF EXISTS notifications.idx_notifications_tenant_expires;
DROP INDEX IF EXISTS platform.idx_audit_log_actor_type;
DROP INDEX IF EXISTS platform.idx_export_jobs_status;
DROP INDEX IF EXISTS platform.idx_cdr_status;
DROP INDEX tenant.idx_staff_tenant_active;
DROP INDEX menu.idx_menu_items_available;

-- 3. Residual deviations kept in production (pinned by test/schema/migrations.test.js):
--    a) tenant.subscriptions.plan still uses the legacy restaurant_plan enum.
CREATE TYPE restaurant_plan AS ENUM ('presence', 'orders', 'catering', 'insights', 'full');
ALTER TABLE tenant.subscriptions ALTER COLUMN plan TYPE restaurant_plan USING plan::text::restaurant_plan;
--    b) notification_preferences: FK without ON DELETE CASCADE, no updated_at trigger.
ALTER TABLE tenant.notification_preferences
  DROP CONSTRAINT notification_preferences_tenant_id_fkey,
  ADD CONSTRAINT notification_preferences_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES tenant.restaurants(id);
DROP TRIGGER trg_updated_at ON tenant.notification_preferences;
--    c) surfaces GIN indexes are not partial.
DROP INDEX menu.idx_categories_surfaces;
DROP INDEX menu.idx_menu_items_surfaces;
CREATE INDEX idx_categories_surfaces ON menu.categories USING gin (surfaces);
CREATE INDEX idx_menu_items_surfaces ON menu.menu_items USING gin (surfaces);
