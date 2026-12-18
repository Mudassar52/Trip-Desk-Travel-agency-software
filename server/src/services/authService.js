const { hashPassword, verifyPassword, passwordPolicyError } = require('../security/password');
const { signJwt, verifyJwt, newRefreshToken, hashToken, newId, TokenError } = require('../security/tokens');

/**
 * Authentication + authorization for the central server.
 *  - login: lockout after repeated failures, same answer for "no such user" and "wrong password", legacy bcrypt hashes upgraded on first login;
 *  - devices: every installation has an id; a revoked device can neither log in nor keep a session;
 *  - sessions: one session per login; the access token (15 min) carries the session id and the server checks the session on EVERY request,
 *    so revoking a session / device / user takes effect immediately, not after the token expires;
 *  - refresh tokens rotate on every use; presenting an old one again means it was stolen -> the whole session is revoked;
 *  - permissions are read from the database on every request. Whatever a token or the React frontend claims is ignored.
 */
class AuthError extends Error { constructor(code, message, status = 401, extra = {}) { super(message); this.code = code; this.status = status; Object.assign(this, extra); } }
const GENERIC = 'Invalid username or password.';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const iso = (ms) => new Date(ms).toISOString();

function createAuthService({ store, config, now = () => Date.now(), legacyVerify = null }) {
  const c = { issuer: 'travel-erp', audience: 'travel-erp-desktop', accessTtlSec: 900, refreshTtlSec: 14 * 86400, maxFailed: 5, lockMinutes: 15, hashParams: {}, ...config };
  const jwtOpts = () => ({ issuer: c.issuer, audience: c.audience });
  const audit = (action, o = {}) => store.appendAudit({ at: iso(now()), actor_id: o.actor || null, action, entity: o.entity || null, entity_id: o.entityId || null, detail: o.detail || null });
  const dummyHash = hashPassword('not-a-real-password', c.hashParams);   // so an unknown username costs the same time as a wrong password

  async function issue(user, session) {
    const t = now();
    const accessToken = signJwt({ sub: user.id, sid: session.id, did: session.deviceId }, c.jwtSecret, { ...jwtOpts(), ttlSec: c.accessTtlSec, now: t });
    const refreshToken = newRefreshToken();
    await store.saveRefreshToken({ tokenHash: hashToken(refreshToken), sessionId: session.id, expiresAt: iso(t + c.refreshTtlSec * 1000), createdAt: iso(t) });
    return { accessToken, refreshToken, expiresIn: c.accessTtlSec };
  }
  async function principalFor(user, session) {
    const access = await store.getAccess(user.id);
    if (!access) throw new AuthError('NO_ROLE', 'Account has no role.', 403);
    return { userId: user.id, username: user.username, fullName: user.fullName, email: user.email || null, phone: user.phone || null, roleId: access.roleId || user.roleId, roleName: access.roleName, isOwner: access.isOwner, permissions: access.permissions, capabilities: access.capabilities, permissionVersion: access.permissionVersion || 1, mustChangePassword: user.mustChangePassword, sessionId: session.id, deviceId: session.deviceId };
  }

  async function login({ username, password, device = {}, ip = null }) {
    const t = now();
    const user = await store.getUserByUsername(String(username || ''));
    if (user && user.lockedUntil && Date.parse(user.lockedUntil) > t) {
      await audit('auth.login_blocked_locked', { actor: user.id, entity: 'user', entityId: user.id });
      throw new AuthError('LOCKED', 'Too many failed attempts. Try again later.', 423, { retryAfterSec: Math.ceil((Date.parse(user.lockedUntil) - t) / 1000) });
    }
    const check = user ? await verifyPassword(password, user.passwordHash, { legacyVerify, params: c.hashParams }) : (await verifyPassword(password, dummyHash, { params: c.hashParams }), { ok: false });
    if (!user || !check.ok || !user.isActive) {
      if (user && user.isActive) {
        const failed = user.failedLogins + 1;
        const lock = failed >= c.maxFailed;
        await store.updateUser(user.id, { failedLogins: lock ? 0 : failed, lockedUntil: lock ? iso(t + c.lockMinutes * 60000) : null });
        await audit(lock ? 'auth.account_locked' : 'auth.login_failed', { actor: user.id, entity: 'user', entityId: user.id, detail: { ip } });
      } else {
        await audit('auth.login_failed', { detail: { ip, reason: user ? 'inactive' : 'unknown_user' } });
      }
      throw new AuthError('BAD_CREDENTIALS', GENERIC);          // identical answer whatever the reason
    }
    const deviceId = UUID.test(String(device.id || '')) ? device.id : newId();
    const known = await store.getDevice(deviceId);
    if (known && known.revokedAt) { await audit('auth.login_blocked_device', { actor: user.id, entity: 'device', entityId: deviceId }); throw new AuthError('DEVICE_REVOKED', 'This device has been blocked by the administrator.', 403); }
    await store.upsertDevice({ id: deviceId, name: String(device.name || '').slice(0, 80), platform: String(device.platform || '').slice(0, 40), ip, now: iso(t) });
    const patch = { failedLogins: 0, lockedUntil: null, lastLoginAt: iso(t) };
    if (check.needsRehash) patch.passwordHash = hashPassword(password, c.hashParams);     // legacy bcrypt / weaker scrypt -> current scrypt
    await store.updateUser(user.id, patch);
    const session = { id: newId(), userId: user.id, deviceId, createdAt: iso(t), lastSeenAt: iso(t), ip };
    await store.createSession(session);
    await audit('auth.login', { actor: user.id, entity: 'session', entityId: session.id, detail: { deviceId, ip, upgradedHash: !!check.needsRehash } });
    return { ...(await issue(user, session)), deviceId, user: await principalFor(user, session) };
  }

  async function authenticate(accessToken) {
    let claims;
    try { claims = verifyJwt(accessToken, c.jwtSecret, { ...jwtOpts(), now: now() }); } catch (e) {
      if (e instanceof TokenError) throw new AuthError(e.code === 'EXPIRED' ? 'TOKEN_EXPIRED' : 'BAD_TOKEN', e.code === 'EXPIRED' ? 'Token expired.' : 'Invalid token.');
      throw e;
    }
    const session = await store.getSession(claims.sid);
    if (!session || session.revokedAt || session.userId !== claims.sub) throw new AuthError('SESSION_REVOKED', 'Session is no longer valid.');
    const [user, device] = await Promise.all([store.getUserById(claims.sub), store.getDevice(session.deviceId)]);
    if (!user || !user.isActive) throw new AuthError('SESSION_REVOKED', 'Session is no longer valid.');
    if (device && device.revokedAt) throw new AuthError('SESSION_REVOKED', 'Session is no longer valid.');
    return principalFor(user, session);
  }

  async function refresh({ refreshToken, deviceId }) {
    const t = now();
    const rec = await store.getRefreshToken(hashToken(refreshToken || ''));
    if (!rec) throw new AuthError('BAD_REFRESH', 'Invalid refresh token.');
    const session = await store.getSession(rec.sessionId);
    if (!session || session.revokedAt) throw new AuthError('BAD_REFRESH', 'Invalid refresh token.');
    if (deviceId && session.deviceId !== deviceId) { await store.revokeSession(session.id, iso(t), 'device_mismatch'); await audit('auth.refresh_device_mismatch', { actor: session.userId, entity: 'session', entityId: session.id }); throw new AuthError('BAD_REFRESH', 'Invalid refresh token.'); }
    if (Date.parse(rec.expiresAt) <= t) throw new AuthError('BAD_REFRESH', 'Refresh token expired.');
    if (!(await store.markRefreshUsed(rec.tokenHash, iso(t)))) {          // already used: either a stolen copy or a replay -> kill the whole session
      await store.revokeSession(session.id, iso(t), 'refresh_reuse');
      await audit('auth.refresh_reuse_detected', { actor: session.userId, entity: 'session', entityId: session.id });
      throw new AuthError('BAD_REFRESH', 'Invalid refresh token.');
    }
    const user = await store.getUserById(session.userId);
    if (!user || !user.isActive) { await store.revokeSession(session.id, iso(t), 'user_inactive'); throw new AuthError('BAD_REFRESH', 'Invalid refresh token.'); }
    return { ...(await issue(user, session)), deviceId: session.deviceId };
  }

  async function logout({ refreshToken }) {
    const rec = await store.getRefreshToken(hashToken(refreshToken || ''));
    if (rec) { await store.revokeSession(rec.sessionId, iso(now()), 'logout'); const s = await store.getSession(rec.sessionId); await audit('auth.logout', { actor: s && s.userId, entity: 'session', entityId: rec.sessionId }); }
  }

  const can = (p, module, action) => !!p && (p.isOwner || !!(p.permissions[module] && p.permissions[module][action]));
  const hasCapability = (p, cap) => !!p && (p.isOwner || p.capabilities.includes(cap));
  function require_(p, module, action) { if (!can(p, module, action)) throw new AuthError('FORBIDDEN', 'You do not have permission to do that.', 403); }

  /** Remote revoke (Owner / anyone with staff.edit). Takes effect on the very next request of that device. */
  async function revokeDevice(actor, deviceId) {
    require_(actor, 'staff', 'edit');
    const d = await store.getDevice(deviceId);
    if (!d) throw new AuthError('NOT_FOUND', 'Device not found.', 404);
    await store.revokeDevice(deviceId, iso(now()));
    await audit('device.revoked', { actor: actor.userId, entity: 'device', entityId: deviceId });
  }

  async function changePassword(principal, { oldPassword, newPassword }) {
    const user = await store.getUserById(principal.userId);
    const ok = await verifyPassword(oldPassword, user.passwordHash, { legacyVerify, params: c.hashParams });
    if (!ok.ok) throw new AuthError('BAD_CREDENTIALS', 'Current password is incorrect.', 403);
    if (user.mustChangePassword && newPassword === oldPassword) throw new AuthError('WEAK_PASSWORD', 'Choose a different password from the temporary one.', 400);
    const bad = passwordPolicyError(newPassword, user.username);
    if (bad) throw new AuthError('WEAK_PASSWORD', bad, 400);
    await store.updateUser(user.id, { passwordHash: hashPassword(newPassword, c.hashParams), mustChangePassword: false });
    const t = iso(now());
    for (const s of await store.listSessions(user.id)) if (s.id !== principal.sessionId && !s.revokedAt) await store.revokeSession(s.id, t, 'password_changed');   // other devices must sign in again
    await audit('auth.password_changed', { actor: user.id, entity: 'user', entityId: user.id });
  }

  /** Owner/Admin sets a temporary password; the person must change it at next login, and every session of theirs ends now. */
  async function adminResetPassword(actor, userId, tempPassword) {
    require_(actor, 'staff', 'edit');
    const bad = passwordPolicyError(tempPassword);
    if (bad) throw new AuthError('WEAK_PASSWORD', bad, 400);
    const target = await store.getUserById(userId);
    if (!target) throw new AuthError('NOT_FOUND', 'User not found.', 404);
    const access = await store.getAccess(userId);
    if (access && access.isOwner && !actor.isOwner) throw new AuthError('FORBIDDEN', 'Only the Owner can reset the Owner password.', 403);
    await store.updateUser(userId, { passwordHash: hashPassword(tempPassword, c.hashParams), mustChangePassword: true, failedLogins: 0, lockedUntil: null });
    await store.revokeUserSessions(userId, iso(now()), 'admin_password_reset');
    await audit('auth.password_reset_by_admin', { actor: actor.userId, entity: 'user', entityId: userId });
  }

  async function removeStaff(actor,id){
    if(!actor.isOwner || actor.userId===id || (await store.getAccess(id))?.isOwner)throw new AuthError('FORBIDDEN','Only the Owner can remove staff.',403);
    if(!await store.getUserById(id))throw new AuthError('NOT_FOUND','Staff member not found.',404);
    const at=iso(now());
    await store.updateUser(id,{isActive:false,removedAt:at});
    await store.revokeUserSessions(id,at,'staff_removed');
    await audit('user.removed',{actor:actor.userId,entity:'user',entityId:id});
  }
  async function setUserActive(actor, userId, active) {
    if((await store.getUserById(userId))?.removedAt) throw new AuthError('NOT_FOUND','Staff member removed.',404);
    require_(actor, 'staff', 'edit');
    const target = await store.getUserById(userId);
    if (!target) throw new AuthError('NOT_FOUND', 'User not found.', 404);
    const access = await store.getAccess(userId);
    if (access && access.isOwner && !actor.isOwner) throw new AuthError('FORBIDDEN', 'Only the Owner can change the Owner account.', 403);
    if (userId === actor.userId && !active) throw new AuthError('FORBIDDEN', 'You cannot deactivate your own account.', 403);
    await store.updateUser(userId, { isActive: !!active });
    if (!active) await store.revokeUserSessions(userId, iso(now()), 'user_deactivated');
    await audit(active ? 'user.activated' : 'user.deactivated', { actor: actor.userId, entity: 'user', entityId: userId });
  }

  /** Signs one person out on every device now (their next request is refused). The Owner account can only be handled by the Owner. */
  async function revokeUserSessions(actor, userId) {
    require_(actor, 'staff', 'edit');
    const target = await store.getUserById(userId);
    if (!target) throw new AuthError('NOT_FOUND', 'User not found.', 404);
    const access = await store.getAccess(userId);
    if (access && access.isOwner && !actor.isOwner) throw new AuthError('FORBIDDEN', 'Only the Owner can change the Owner account.', 403);
    const open = (await store.listSessions(userId)).filter((s) => !s.revokedAt).length;
    await store.revokeUserSessions(userId, iso(now()), 'revoked_by_admin');
    await audit('user.sessions_revoked', { actor: actor.userId, entity: 'user', entityId: userId, detail: { sessions: open } });
    return { revoked: open };
  }
  /** Sessions of one person (no tokens, only when / where), for the Devices & Sessions screen. */
  async function listUserSessions(actor, userId) {
    require_(actor, 'staff', 'view');
    const devices = new Map((await store.listDevices()).map((d) => [d.id, d]));
    return (await store.listSessions(userId)).map((s) => { const d = devices.get(s.deviceId) || {}; return { id: s.id, deviceId: s.deviceId, deviceName: d.name || null, platform: d.platform || null, deviceRevoked: !!d.revokedAt, createdAt: s.createdAt, lastSeenAt: s.lastSeenAt, ip: s.ip || null, revokedAt: s.revokedAt, revokedReason: s.revokedReason }; });
  }

  return { login, authenticate, refresh, logout, can, hasCapability, require: require_, revokeDevice, revokeUserSessions, listUserSessions, changePassword, adminResetPassword, removeStaff, setUserActive, AuthError };
}

module.exports = { createAuthService, AuthError };
