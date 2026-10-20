-- The statements tmp_fix_event_outbox_schema.js ran against production (commit 880fcd1,
-- 2026-06-10) so that v23's poll index could be created. That script is now retired —
-- kravon_schema_v20.sql creates this shape directly.
ALTER TABLE platform.event_outbox
  ADD COLUMN IF NOT EXISTS attempts INT NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS last_error TEXT,
  ADD COLUMN IF NOT EXISTS delivered_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
UPDATE platform.event_outbox
  SET attempts = COALESCE(retry_count, 0),
      last_error = COALESCE(error_detail, last_error)
  WHERE retry_count IS NOT NULL OR error_detail IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_event_outbox_poll
  ON platform.event_outbox (next_attempt_at, status)
  WHERE status IN ('pending', 'failed');
