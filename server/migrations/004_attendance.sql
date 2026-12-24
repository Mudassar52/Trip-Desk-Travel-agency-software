-- 004: attendance, work segments (active / idle / break / locked), live presence, attendance settings.
-- attendance_events and work_segments are append-only: finalised history is never edited; corrections are separate approved records (later).
-- Times: occurred (device clock) are kept as sent; recorded_at is the server's own clock.
CREATE TABLE attendance_events (
  seq         bigserial PRIMARY KEY,
  id          uuid NOT NULL UNIQUE,
  user_id     uuid NOT NULL,
  device_id   uuid,
  type        text NOT NULL CHECK (type IN ('login','logout','break_start','break_end','app_start','app_crash')),
  at          timestamptz NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ix_att_events_user ON attendance_events (user_id, at);

CREATE TABLE work_segments (
  seq         bigserial PRIMARY KEY,
  id          uuid NOT NULL UNIQUE,
  user_id     uuid NOT NULL,
  device_id   uuid,
  state       text NOT NULL CHECK (state IN ('active','idle','break','locked')),
  module      text,
  start_at    timestamptz NOT NULL,
  end_at      timestamptz NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT now(),
  CHECK (end_at > start_at)
);
CREATE INDEX ix_segments_user ON work_segments (user_id, start_at);

CREATE FUNCTION attendance_append_only() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION '% is append-only', TG_TABLE_NAME; END;
$$;
CREATE TRIGGER att_events_no_change BEFORE UPDATE OR DELETE ON attendance_events FOR EACH ROW       EXECUTE FUNCTION attendance_append_only();
CREATE TRIGGER att_events_no_trunc  BEFORE TRUNCATE          ON attendance_events FOR EACH STATEMENT EXECUTE FUNCTION attendance_append_only();
CREATE TRIGGER segments_no_change   BEFORE UPDATE OR DELETE ON work_segments     FOR EACH ROW       EXECUTE FUNCTION attendance_append_only();
CREATE TRIGGER segments_no_trunc    BEFORE TRUNCATE          ON work_segments     FOR EACH STATEMENT EXECUTE FUNCTION attendance_append_only();

-- Latest heartbeat per person and device (a live value, not history; it may be overwritten).
CREATE TABLE presence (
  user_id           uuid NOT NULL,
  device_id         uuid NOT NULL,
  state             text NOT NULL,
  module            text,
  last_input_at     timestamptz,
  last_heartbeat_at timestamptz NOT NULL,
  app_visible       boolean,
  last_sync_at      timestamptz,
  PRIMARY KEY (user_id, device_id)
);

CREATE TABLE attendance_settings (
  id   integer PRIMARY KEY CHECK (id = 1),
  data jsonb NOT NULL
);
