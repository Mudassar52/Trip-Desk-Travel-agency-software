-- 012: one staff identity for the desktop (offline) and the central server.
-- Additive only: existing users, roles, password hashes and sessions are untouched.
--  * roles.permission_version  - goes up by one on every change of a role's rights, so a desktop can tell that its offline snapshot is stale;
--  * users.registered_via      - where the canonical identity was first created ('server', or a desktop that was offline at the time);
--  * users.registered_device_id- the desktop that created it while offline (NULL when created on the server);
--  * users.last_login_at       - shown in the staff directory.
-- The users.id UUID (already the primary key) IS the canonical staff id. A desktop that creates someone while offline proposes that UUID
-- itself; the primary key makes a retried registration land on the same row instead of creating a second account.
ALTER TABLE roles ADD COLUMN permission_version integer NOT NULL DEFAULT 1 CHECK (permission_version >= 1);
ALTER TABLE users ADD COLUMN registered_via text NOT NULL DEFAULT 'server' CHECK (registered_via IN ('server', 'desktop_offline', 'desktop_local'));
ALTER TABLE users ADD COLUMN registered_device_id uuid;
ALTER TABLE users ADD COLUMN last_login_at timestamptz;
CREATE INDEX ix_sessions_user_active ON sessions (user_id) WHERE revoked_at IS NULL;
