const crypto = require('crypto');
const { GENESIS, entryHash } = require('../security/auditChain');

/**
 * PostgreSQL implementation of the Store interface (same behaviour as memoryStore.js; both run the SAME contract tests).
 * Only parameterised queries - no value is ever concatenated into SQL. Timestamps leave this file as ISO strings, like the memory store.
 *
 * Verified against a real PostgreSQL 16 with:  PG_TEST_URL=postgres://... npm test   (tests/pgStore.test.js)
 */
const iso = (v) => (v ? new Date(v).toISOString() : null);
const AUDIT_LOCK = 7301002;

function createPgStore(pool, scoped = false) {
  const q = (text, params) => pool.query(text, params);
  const userRow = (r) => r && ({ id: r.id, username: r.username, removedAt: iso(r.removed_at), displayName:r.display_name, avatar:r.avatar, fullName: r.full_name, email: r.email, phone: r.phone, passwordHash: r.password_hash, roleId: r.role_id, isActive: r.is_active, mustChangePassword: r.must_change_password, failedLogins: r.failed_logins, lockedUntil: iso(r.locked_until), registeredVia: r.registered_via || 'server', registeredDeviceId: r.registered_device_id || null, lastLoginAt: iso(r.last_login_at) });
  const deviceRow = (r) => r && ({ id: r.id, name: r.name, platform: r.platform, firstSeenAt: iso(r.first_seen_at), lastSeenAt: iso(r.last_seen_at), lastIp: r.last_ip, revokedAt: iso(r.revoked_at) });
  const sessionRow = (r) => r && ({ id: r.id, userId: r.user_id, deviceId: r.device_id, createdAt: iso(r.created_at), lastSeenAt: iso(r.last_seen_at), ip: r.ip, revokedAt: iso(r.revoked_at), revokedReason: r.revoked_reason });
  const USER_PATCH = { removedAt:'removed_at', displayName:'display_name', avatar:'avatar', passwordHash: 'password_hash', mustChangePassword: 'must_change_password', failedLogins: 'failed_logins', lockedUntil: 'locked_until', isActive: 'is_active', fullName: 'full_name', email: 'email', phone: 'phone', roleId: 'role_id', lastLoginAt: 'last_login_at' };

  async function inTransaction(fn) {
    if (scoped) return fn(pool);
    const client = await pool.connect();
    try { await client.query('BEGIN'); const r = await fn(client); await client.query('COMMIT'); return r; }
    catch (e) { try { await client.query('ROLLBACK'); } catch (_) { /* connection already gone */ } throw e; }
    finally { client.release(); }
  }
  const writePermissions = async (c, roleId, permissions) => {
    await c.query('DELETE FROM role_permissions WHERE role_id = $1', [roleId]);
    for (const [module, p] of Object.entries(permissions || {})) await c.query('INSERT INTO role_permissions (role_id, module, can_view, can_create, can_edit, can_delete) VALUES ($1,$2,$3,$4,$5,$6)', [roleId, module, !!p.view, !!p.create, !!p.edit, !!p.delete]);
  };

  return {
    kind: 'postgres',
    async ownerSetupComplete() {
      return (await q(`SELECT EXISTS (SELECT 1 FROM owner_setup)
        OR EXISTS (SELECT 1 FROM users u JOIN roles r ON r.id=u.role_id WHERE r.is_owner) AS done`)).rows[0].done;
    },
    async provisionOwner(create) {
      return inTransaction(async client => {
        // The desktop endpoint and server CLI share this database-wide transaction.
        await client.query('SELECT pg_advisory_xact_lock(7301017)');
        const tx = createPgStore(client, true);
        if (await tx.ownerSetupComplete()) {
          throw Object.assign(new Error('An Owner account already exists. Please sign in.'), { code: 'SETUP_CLOSED' });
        }
        const id = await create(tx);
        await client.query('INSERT INTO owner_setup(singleton) VALUES (true)');
        return id;
      });
    },
    async createRole({ id = crypto.randomUUID(), name, description = '', isOwner = false, permissions = {}, capabilities = [] }) {
      return inTransaction(async (c) => {
        try { await c.query('INSERT INTO roles (id, name, description, is_owner, capabilities) VALUES ($1,$2,$3,$4,$5)', [id, name, description, isOwner, capabilities]); }
        catch (e) { if (e.code === '23505') throw new Error('Role name already exists.'); throw e; }
        await writePermissions(c, id, permissions); return id;
      });
    },
    async getRole(id) {
      const r = (await q('SELECT * FROM roles WHERE id = $1', [id])).rows[0]; if (!r) return undefined;
      const perms = {}; for (const p of (await q('SELECT * FROM role_permissions WHERE role_id = $1', [id])).rows) perms[p.module] = { view: +p.can_view, create: +p.can_create, edit: +p.can_edit, delete: +p.can_delete };
      return { id: r.id, name: r.name, description: r.description, isOwner: r.is_owner, permissions: perms, capabilities: r.capabilities, permissionVersion: r.permission_version || 1 };
    },
    async findRoleByName(name) { const r = (await q('SELECT id FROM roles WHERE lower(name) = lower($1)', [String(name)])).rows[0]; return r ? this.getRole(r.id) : undefined; },
    async countUsersWithRole(roleId) { return (await q('SELECT count(*)::int AS n FROM users WHERE role_id = $1', [roleId])).rows[0].n; },
    async listUsers() {
      return (await q(`SELECT u.*, r.name AS role_name, r.is_owner,
          (SELECT count(*)::int FROM sessions s WHERE s.user_id = u.id AND s.revoked_at IS NULL) AS active_sessions,
          (SELECT count(DISTINCT s.device_id)::int FROM sessions s WHERE s.user_id = u.id) AS device_count
        FROM users u JOIN roles r ON r.id = u.role_id ORDER BY lower(u.username)`)).rows.map((r) => ({ ...userRow(r), roleName: r.role_name, isOwner: r.is_owner, activeSessions: r.active_sessions, deviceCount: r.device_count }));
    },
    async listRoles() { const rows = (await q('SELECT * FROM roles ORDER BY lower(name)')).rows; const out = []; for (const r of rows) out.push(await this.getRole(r.id)); return out; },
    async setRoleCapabilities(roleId, caps) { await q('UPDATE roles SET capabilities = $2 WHERE id = $1', [roleId, caps]); },
    async setRolePermissions(roleId, permissions) { await inTransaction((c) => writePermissions(c, roleId, permissions)); },
    /** Rights and capabilities of a role replaced together, in ONE transaction, with the version raised by one (a half-applied change is impossible). */
    async replaceRoleAccess(roleId, permissions, capabilities) {
      return inTransaction(async (c) => {
        await writePermissions(c, roleId, permissions);
        const r = await c.query('UPDATE roles SET capabilities = $2, permission_version = permission_version + 1 WHERE id = $1 RETURNING permission_version', [roleId, capabilities]);
        return r.rows[0] ? r.rows[0].permission_version : null;
      });
    },
    async createUser(u) {
      const id = u.id || crypto.randomUUID();
      try { await q('INSERT INTO users (id, username, full_name, email, phone, password_hash, role_id, is_active, must_change_password, registered_via, registered_device_id) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)', [id, u.username.toLowerCase(), u.fullName, u.email || null, u.phone || null, u.passwordHash, u.roleId, u.isActive !== false, !!u.mustChangePassword, u.registeredVia || 'server', u.registeredDeviceId || null]); }
      catch (e) { if (e.code === '23505') throw new Error(e.constraint === 'users_pkey' ? 'User id already exists.' : 'Username already exists.'); throw e; }
      return id;
    },
    async getUserByUsername(username) { return userRow((await q('SELECT * FROM users WHERE lower(username) = lower($1)', [String(username)])).rows[0]) || undefined; },
    async getUserById(id) { return userRow((await q('SELECT * FROM users WHERE id = $1', [id])).rows[0]) || undefined; },
    async updateUser(id, patch) {
      const keys = Object.keys(patch).filter((k) => USER_PATCH[k]);
      if (!keys.length) return;
      await q(`UPDATE users SET ${keys.map((k, i) => `${USER_PATCH[k]} = $${i + 2}`).join(', ')}, updated_at = now() WHERE id = $1`, [id, ...keys.map((k) => patch[k])]);
    },
    async getAccess(userId) {
      const r = (await q('SELECT r.id, r.name, r.is_owner, r.capabilities, r.permission_version FROM users u JOIN roles r ON r.id = u.role_id WHERE u.id = $1', [String(userId)]).catch(() => ({ rows: [] }))).rows[0];
      if (!r) return null;
      const permissions = {}; for (const p of (await q('SELECT * FROM role_permissions WHERE role_id = $1', [r.id])).rows) permissions[p.module] = { view: +p.can_view, create: +p.can_create, edit: +p.can_edit, delete: +p.can_delete };
      return { roleId: r.id, roleName: r.name, isOwner: r.is_owner, permissions, capabilities: r.capabilities, permissionVersion: r.permission_version || 1 };
    },
    async upsertDevice({ id, name, platform, ip, now }) {
      const r = await q(`INSERT INTO devices (id, name, platform, first_seen_at, last_seen_at, last_ip) VALUES ($1, COALESCE(NULLIF($2,''), 'Unknown device'), NULLIF($3,''), $4, $4, $5)
        ON CONFLICT (id) DO UPDATE SET name = COALESCE(NULLIF($2,''), devices.name), platform = COALESCE(NULLIF($3,''), devices.platform), last_seen_at = $4, last_ip = COALESCE($5, devices.last_ip) RETURNING *`, [id, name || '', platform || '', now, ip || null]);
      return deviceRow(r.rows[0]);
    },
    async getDevice(id) { return deviceRow((await q('SELECT * FROM devices WHERE id = $1', [id])).rows[0]) || undefined; },
    async listDevices() { return (await q('SELECT * FROM devices ORDER BY first_seen_at')).rows.map(deviceRow); },
    async revokeDevice(id, now) {
      await inTransaction(async (c) => {
        await c.query('UPDATE devices SET revoked_at = $2 WHERE id = $1 AND revoked_at IS NULL', [id, now]);
        await c.query("UPDATE sessions SET revoked_at = $2, revoked_reason = 'device_revoked' WHERE device_id = $1 AND revoked_at IS NULL", [id, now]);
      });
    },
    async createSession(s) { await q('INSERT INTO sessions (id, user_id, device_id, created_at, last_seen_at, ip) VALUES ($1,$2,$3,$4,$5,$6)', [s.id, s.userId, s.deviceId, s.createdAt, s.lastSeenAt || s.createdAt, s.ip || null]); },
    async getSession(id) { return sessionRow((await q('SELECT * FROM sessions WHERE id = $1', [String(id)]).catch(() => ({ rows: [] }))).rows[0]) || undefined; },   // a malformed id is "not found", not a 500
    async listSessions(userId) { return (userId ? await q('SELECT * FROM sessions WHERE user_id = $1 ORDER BY created_at', [userId]) : await q('SELECT * FROM sessions ORDER BY created_at')).rows.map(sessionRow); },
    async revokeSession(id, now, reason) { await q('UPDATE sessions SET revoked_at = $2, revoked_reason = $3 WHERE id = $1 AND revoked_at IS NULL', [id, now, reason]); },
    async revokeUserSessions(userId, now, reason) { await q('UPDATE sessions SET revoked_at = $2, revoked_reason = $3 WHERE user_id = $1 AND revoked_at IS NULL', [userId, now, reason]); },
    async saveRefreshToken(t) { await q('INSERT INTO refresh_tokens (token_hash, session_id, expires_at, created_at) VALUES ($1,$2,$3,$4)', [t.tokenHash, t.sessionId, t.expiresAt, t.createdAt]); },
    async getRefreshToken(tokenHash) { const r = (await q('SELECT * FROM refresh_tokens WHERE token_hash = $1', [tokenHash])).rows[0]; return r ? { tokenHash: r.token_hash, sessionId: r.session_id, expiresAt: iso(r.expires_at), createdAt: iso(r.created_at), usedAt: iso(r.used_at) } : undefined; },
    async markRefreshUsed(tokenHash, now) { return (await q('UPDATE refresh_tokens SET used_at = $2 WHERE token_hash = $1 AND used_at IS NULL', [tokenHash, now])).rowCount === 1; },   // atomic: exactly one caller wins
    async appendAudit(e) {
      return inTransaction(async (c) => {
        await c.query('SELECT pg_advisory_xact_lock($1)', [AUDIT_LOCK]);                 // one writer at a time keeps the chain linear
        const last = (await c.query('SELECT hash FROM audit_log ORDER BY seq DESC LIMIT 1')).rows[0];
        const prev = last ? last.hash : GENESIS;
        const row = { at: e.at, actor_id: e.actor_id ?? null, action: e.action, entity: e.entity ?? null, entity_id: e.entity_id ?? null, detail: e.detail ?? null };
        const r = await c.query('INSERT INTO audit_log (at, actor_id, action, entity, entity_id, detail, prev_hash, hash) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING seq', [row.at, row.actor_id, row.action, row.entity, row.entity_id, row.detail === null ? null : JSON.stringify(row.detail), prev, entryHash(prev, row)]);
        return Number(r.rows[0].seq);
      });
    },
    async listAudit() { return (await q('SELECT seq, at, actor_id, action, entity, entity_id, detail, prev_hash, hash FROM audit_log ORDER BY seq')).rows.map((r) => ({ ...r, seq: Number(r.seq) })); }
  };
}
module.exports = { createPgStore };
