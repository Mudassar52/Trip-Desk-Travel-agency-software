-- 002: central copy of the synchronised business data.
-- sync_rows    = current state of every synced record (identity = table + UUID)
-- sync_changes = the ordered change feed (seq) AND the per-record history used to detect conflicting edits; append-only
-- sync_ops     = results of committed operations, so a retried operation is answered "duplicate" instead of being applied twice
CREATE TABLE sync_rows (
  tbl        text    NOT NULL,
  sync_id    uuid    NOT NULL,
  rev        integer NOT NULL CHECK (rev >= 1),
  cols       jsonb   NOT NULL,
  fk         jsonb   NOT NULL DEFAULT '{}',
  deleted    boolean NOT NULL DEFAULT false,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tbl, sync_id)
);

CREATE TABLE sync_changes (
  seq     bigserial PRIMARY KEY,
  tbl     text    NOT NULL,
  sync_id uuid    NOT NULL,
  rev     integer NOT NULL,
  op      text    NOT NULL CHECK (op IN ('insert', 'update', 'delete', 'inc')),
  cols    jsonb,
  fk      jsonb,
  deltas  jsonb,
  fields  text[]  NOT NULL DEFAULT '{}',
  origin  uuid,                                  -- device of the verified session (no foreign key: the feed must outlive device records)
  user_id uuid,
  at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ix_sync_changes_row ON sync_changes (tbl, sync_id, rev);

CREATE TABLE sync_ops (
  op_id  uuid PRIMARY KEY,
  result jsonb NOT NULL,
  at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ix_sync_ops_at ON sync_ops (at);      -- allows pruning very old entries later

CREATE FUNCTION sync_changes_append_only() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'sync_changes is append-only';
END;
$$;
CREATE TRIGGER sync_changes_no_change   BEFORE UPDATE OR DELETE ON sync_changes FOR EACH ROW       EXECUTE FUNCTION sync_changes_append_only();
CREATE TRIGGER sync_changes_no_truncate BEFORE TRUNCATE          ON sync_changes FOR EACH STATEMENT EXECUTE FUNCTION sync_changes_append_only();
