-- 003: staff activity log (append-only) and central notifications.
-- activity_log: one row per business action by a staff member. user, name and device are taken from the verified session, never from the
--   client. occurred_at = when it happened on the device (kept even if it was offline); recorded_at = when the server received it.
--   Rows cannot be changed or deleted, except by the retention function activity_prune() which the application only offers to the Owner.
CREATE TABLE activity_log (
  seq         bigserial PRIMARY KEY,
  id          uuid NOT NULL UNIQUE,                 -- client-generated event id = idempotency key (a retried upload never doubles an event)
  user_id     uuid NOT NULL,
  user_name   text NOT NULL,
  action      text NOT NULL,
  module      text NOT NULL,
  record_ref  text,
  prev_value  jsonb,
  new_value   jsonb,
  device_id   uuid,
  origin      text NOT NULL CHECK (origin IN ('online', 'offline')),
  success     boolean NOT NULL DEFAULT true,
  sync_status text NOT NULL DEFAULT 'synced',
  occurred_at timestamptz NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ix_activity_user_time ON activity_log (user_id, occurred_at DESC);
CREATE INDEX ix_activity_time ON activity_log (occurred_at DESC);
CREATE INDEX ix_activity_module ON activity_log (module, occurred_at DESC);

CREATE FUNCTION activity_log_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' AND current_setting('app.activity_prune', true) = 'on' THEN RETURN OLD; END IF;
  RAISE EXCEPTION 'activity_log is append-only';
END;
$$;
CREATE TRIGGER activity_log_no_update   BEFORE UPDATE OR DELETE ON activity_log FOR EACH ROW       EXECUTE FUNCTION activity_log_guard();
CREATE TRIGGER activity_log_no_truncate BEFORE TRUNCATE          ON activity_log FOR EACH STATEMENT EXECUTE FUNCTION activity_log_guard();

-- Retention: the ONLY way rows leave the log. Deletes rows older than the given moment and returns how many.
CREATE FUNCTION activity_prune(older_than timestamptz) RETURNS bigint LANGUAGE plpgsql AS $$
DECLARE n bigint;
BEGIN
  PERFORM set_config('app.activity_prune', 'on', true);
  DELETE FROM activity_log WHERE occurred_at < older_than;
  GET DIAGNOSTICS n = ROW_COUNT;
  PERFORM set_config('app.activity_prune', 'off', true);
  RETURN n;
END;
$$;

CREATE TABLE notifications (
  seq        bigserial PRIMARY KEY,
  id         uuid NOT NULL UNIQUE,
  user_id    uuid NOT NULL,                        -- the recipient; a person only ever reads their own rows
  type       text NOT NULL,
  title      text NOT NULL,
  body       text NOT NULL DEFAULT '',
  ref        jsonb,                                -- what to open: {module, id}
  dedupe_key text,
  created_at timestamptz NOT NULL DEFAULT now(),
  read_at    timestamptz
);
CREATE INDEX ix_notifications_user ON notifications (user_id, seq DESC);
CREATE INDEX ix_notifications_unread ON notifications (user_id) WHERE read_at IS NULL;
CREATE UNIQUE INDEX ux_notifications_dedupe ON notifications (user_id, dedupe_key) WHERE dedupe_key IS NOT NULL;
