const crypto = require('crypto');
const { GENESIS, entryHash } = require('../security/auditChain');

/**
 * In-memory implementation of the Store interface (tests, and a reference for the PostgreSQL store in pgStore.js).
 * Both implementations are exercised by the SAME contract tests (tests/storeContract.js).
 * Everything is async so the two stores are interchangeable.
 */
function createMemoryStore() {
  const users = new Map(); const roles = new Map(); const devices = new Map(); const sessions = new Map(); const refresh = new Map(); const audit = [];
  const clone = (o) => (o ? JSON.parse(JSON.stringify(o)) : o);
  return {
    kind: 'memory',
    async createRole({ id = crypto.randomUUID(), name, description = '', isOwner = false, permissions = {}, capabilities = [] }) {
      if ([...roles.values()].some((r) => r.name.toLowerCase() === name.toLowerCase())) throw new Error('Role name already exists.');
      roles.set(id, { id, name, description, isOwner, permissions: clone(permissions), capabilities: [...capabilities], permissionVersion: 1 }); return id;
    },
    async getRole(id) { return clone(roles.get(id)); },
    async findRoleByName(name) { return clone([...roles.values()].find((r) => r.name.toLowerCase() === String(name).toLowerCase())); },
    async countUsersWithRole(roleId) { return [...users.values()].filter((u) => u.roleId === roleId).length; },
    async setRolePermissions(roleId, permissions) { roles.get(roleId).permissions = clone(permissions); },
    async createUser(u) {
      const id = u.id || crypto.randomUUID();
      if (users.has(id)) throw new Error('User id already exists.');
      if ([...users.values()].some((x) => x.username === u.username.toLowerCase())) throw new Error('Username already exists.');
      users.set(id, { id, username: u.username.toLowerCase(), fullName: u.fullName, email: u.email || null, phone: u.phone || null, passwordHash: u.passwordHash, roleId: u.roleId, isActive: u.isActive !== false, mustChangePassword: !!u.mustChangePassword, failedLogins: 0, lockedUntil: null, registeredVia: u.registeredVia || 'server', registeredDeviceId: u.registeredDeviceId || null, lastLoginAt: null });
      return id;
    },
    async listUsers() {
      return [...users.values()].sort((a, b) => a.username.localeCompare(b.username)).map((u) => { const r = roles.get(u.roleId); const own = [...sessions.values()].filter((s) => s.userId === u.id);
        return clone({ ...u, roleName: r ? r.name : null, isOwner: !!(r && r.isOwner), activeSessions: own.filter((s) => !s.revokedAt).length, deviceCount: new Set(own.map((s) => s.deviceId)).size }); });
    },
    async replaceRoleAccess(roleId, permissions, capabilities) { const r = roles.get(roleId); if (!r) return null; r.permissions = clone(permissions); r.capabilities = [...capabilities]; r.permissionVersion = (r.permissionVersion || 1) + 1; return r.permissionVersion; },
    async listRoles() { return [...roles.values()].map(clone); },
    async setRoleCapabilities(roleId, caps) { roles.get(roleId).capabilities = [...caps]; },
    async getUserByUsername(username) { const u = [...users.values()].find((x) => x.username === String(username).toLowerCase()); return clone(u); },
    async getUserById(id) { return clone(users.get(id)); },
    async updateUser(id, patch) { Object.assign(users.get(id), patch); },
    async getAccess(userId) { const u = users.get(userId); const r = u && roles.get(u.roleId); return r ? { roleId: r.id, roleName: r.name, isOwner: r.isOwner, permissions: clone(r.permissions), capabilities: [...r.capabilities], permissionVersion: r.permissionVersion || 1 } : null; },
    async upsertDevice({ id, name, platform, ip, now }) {
      const d = devices.get(id);
      if (d) { Object.assign(d, { name: name || d.name, platform: platform || d.platform, lastSeenAt: now, lastIp: ip || d.lastIp }); return clone(d); }
      const nd = { id, name: name || 'Unknown device', platform: platform || null, firstSeenAt: now, lastSeenAt: now, lastIp: ip || null, revokedAt: null };
      devices.set(id, nd); return clone(nd);
    },
    async getDevice(id) { return clone(devices.get(id)); },
    async listDevices() { return [...devices.values()].map(clone); },
    async revokeDevice(id, now) { const d = devices.get(id); if (d && !d.revokedAt) d.revokedAt = now; for (const s of sessions.values()) if (s.deviceId === id && !s.revokedAt) { s.revokedAt = now; s.revokedReason = 'device_revoked'; } },
    async createSession(s) { sessions.set(s.id, { ...s, revokedAt: null, revokedReason: null }); },
    async getSession(id) { return clone(sessions.get(id)); },
    async listSessions(userId) { return [...sessions.values()].filter((s) => !userId || s.userId === userId).map(clone); },
    async revokeSession(id, now, reason) { const s = sessions.get(id); if (s && !s.revokedAt) { s.revokedAt = now; s.revokedReason = reason; } },
    async revokeUserSessions(userId, now, reason) { for (const s of sessions.values()) if (s.userId === userId && !s.revokedAt) { s.revokedAt = now; s.revokedReason = reason; } },
    async saveRefreshToken(t) { refresh.set(t.tokenHash, { ...t, usedAt: null }); },
    async getRefreshToken(tokenHash) { return clone(refresh.get(tokenHash)); },
    async markRefreshUsed(tokenHash, now) { const t = refresh.get(tokenHash); if (!t || t.usedAt) return false; t.usedAt = now; return true; },   // atomic "first use wins"
    async appendAudit(e) {
      const prev = audit.length ? audit[audit.length - 1].hash : GENESIS;
      const row = { seq: audit.length + 1, at: e.at, actor_id: e.actor_id ?? null, action: e.action, entity: e.entity ?? null, entity_id: e.entity_id ?? null, detail: e.detail ?? null, prev_hash: prev };
      row.hash = entryHash(prev, row); audit.push(row); return row.seq;
    },
    async listAudit() { return audit.map(clone); },
    _tamperAudit(i, patch) { Object.assign(audit[i], patch); }   // test hook only: simulates someone editing the table behind the application's back
  };
}
module.exports = { createMemoryStore };
