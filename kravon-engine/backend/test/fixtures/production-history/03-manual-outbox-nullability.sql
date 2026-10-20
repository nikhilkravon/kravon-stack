-- Applied to production by hand at some point (no repo file does this): outbox.js
-- inserts without aggregate_type / aggregate_id, which requires them to be nullable.
ALTER TABLE platform.event_outbox
  ALTER COLUMN aggregate_type DROP NOT NULL,
  ALTER COLUMN aggregate_id   DROP NOT NULL;
