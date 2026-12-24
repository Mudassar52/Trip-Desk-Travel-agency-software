-- 001: staff accounts, roles/permissions, devices, sessions, refresh tokens, tamper-evident audit log.
-- Single-agency deployment: there is deliberately no organization_id (see docs/upgrade-v2 D8).

CREATE TABLE roles (
  id           uuid PRIMARY KEY,
  name         text NOT NULL,
  description  text NOT NULL DEFAULT '',
  is_owner     boolean NOT NULL DEFAULT false,
  capabilities text[] NOT NULL DEFAULT '{}',
  created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX ux_roles_name ON roles (lower(name));
-- At most one Owner role may exist.
CREATE UNIQUE INDEX ux_roles_single_owner ON roles (is_owner) WHERE is_owner;

CREATE TABLE role_permissions (
  role_id    uuid NOT NULL REFERENCES roles(id) ON DELETE CASCADE,
  module     text NOT NULL,
  can_view   boolean NOT NULL DEFAULT false,
  can_create boolean NOT NULL DEFAULT false,
  can_edit   boolean NOT NULL DEFAULT false,
  can_delete boolean NOT NULL DEFAULT false,
  PRIMARY KEY (role_id, module)
);

CREATE TABLE users (
  id                   uuid PRIMARY KEY,
  username             text NOT NULL,
  full_name            text NOT NULL,
  email                text,
  phone                text,
  password_hash        text NOT NULL,
  role_id              uuid NOT NULL REFERENCES roles(id),
  is_active            boolean NOT NULL DEFAULT true,
  must_change_password boolean NOT NULL DEFAULT false,
  failed_logins        integer NOT NULL DEFAULT 0 CHECK (failed_logins >= 0),
  locked_until         timestamptz,
  legacy_id            integer,                       -- id in the desktop SQLite database (set by the Phase 3 importer)
  created_at           timestamptz NOT NULL DEFAULT now(),
  updated_at           timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX ux_users_username ON users (lower(username));
CREATE UNIQUE INDEX ux_users_legacy_id ON users (legacy_id) WHERE legacy_id IS NOT NULL;
CREATE INDEX ix_users_role ON users (role_id);

CREATE TABLE devices (
  id            uuid PRIMARY KEY,
  name          text NOT NULL,
  platform      text,
  first_seen_at timestamptz NOT NULL,
  last_seen_at  timestamptz NOT NULL,
  last_ip       text,
  revoked_at    timestamptz
);

CREATE TABLE sessions (
  id             uuid PRIMARY KEY,
  user_id        uuid NOT NULL REFERENCES users(id),
  device_id      uuid NOT NULL REFERENCES devices(id),
  created_at     timestamptz NOT NULL,
  last_seen_at   timestamptz NOT NULL,
  ip             text,
  revoked_at     timestamptz,
  revoked_reason text
);
CREATE INDEX ix_sessions_user ON sessions (user_id);
CREATE INDEX ix_sessions_device ON sessions (device_id);

CREATE TABLE refresh_tokens (
  token_hash text PRIMARY KEY,                         -- SHA-256 of the token; the token itself is never stored
  session_id uuid NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL,
  used_at    timestamptz
);
CREATE INDEX ix_refresh_session ON refresh_tokens (session_id);

-- `at` is TEXT on purpose: the entry hash covers the exact ISO string, and a timestamptz would come back formatted differently.
CREATE TABLE audit_log (
  seq       bigserial PRIMARY KEY,
  at        text NOT NULL,
  actor_id  uuid,
  action    text NOT NULL,
  entity    text,
  entity_id text,
  detail    jsonb,
  prev_hash text NOT NULL,
  hash      text NOT NULL
);
CREATE INDEX ix_audit_actor ON audit_log (actor_id, seq);
CREATE INDEX ix_audit_entity ON audit_log (entity, entity_id);

CREATE FUNCTION audit_log_append_only() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'audit_log is append-only';
END;
$$;
CREATE TRIGGER audit_log_no_change   BEFORE UPDATE OR DELETE ON audit_log FOR EACH ROW       EXECUTE FUNCTION audit_log_append_only();
CREATE TRIGGER audit_log_no_truncate BEFORE TRUNCATE          ON audit_log FOR EACH STATEMENT EXECUTE FUNCTION audit_log_append_only();
