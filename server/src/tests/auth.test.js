const { createMemoryStore } = require('../database/memoryStore');
const { createAuthService } = require('../services/authService');
const { hashPassword } = require('../security/password');
const { signJwt } = require('../security/tokens');
const { verifyChain } = require('../security/auditChain');
const { ROLE_PRESETS } = require('../security/roles');

const FAST = { N: 1024, r: 8, p: 1 };
const SECRET = 's'.repeat(48);
const DEV_A = '11111111-1111-4111-8111-111111111111';
const DEV_B = '22222222-2222-4222-8222-222222222222';

describe('authentication service', () => {
  let store; let auth; let T; let ids;
  const now = () => T;
  const login = (username, password = 'Correct-Pass-1', device = { id: DEV_A, name: 'Front desk PC', platform: 'win32' }) => auth.login({ username, password, device, ip: '10.0.0.5' });
  const fails = async (p, code) => { let err; try { await p; } catch (e) { err = e; } expect(err && err.code).toBe(code); return err; };

  beforeEach(async () => {
    T = Date.parse('2026-12-01T09:00:00Z');
    store = createMemoryStore();
    auth = createAuthService({ store, now, config: { jwtSecret: SECRET, hashParams: FAST }, legacyVerify: async (plain, stored) => stored === '$2b$10$LEGACYHASHFORTESTING000' && plain === 'Old-Desktop-Pw1' });
    ids = {};
    for (const [name, r] of Object.entries(ROLE_PRESETS)) ids[name] = await store.createRole({ name, description: r.description, isOwner: !!r.isOwner, permissions: r.permissions, capabilities: r.capabilities });
    const mk = (username, role, extra = {}) => store.createUser({ username, fullName: username.toUpperCase(), roleId: ids[role], passwordHash: hashPassword('Correct-Pass-1', FAST), ...extra });
    ids.owner = await mk('owner', 'Owner'); ids.admin = await mk('admin', 'Administrator'); ids.officer = await mk('officer', 'Booking Officer');
    ids.acc = await mk('accountant', 'Accountant'); ids.ro = await mk('readonly', 'Read Only Staff');
    ids.legacy = await store.createUser({ username: 'legacy', fullName: 'Legacy', roleId: ids['Sales Agent'], passwordHash: '$2b$10$LEGACYHASHFORTESTING000' });
  });

  it('logs in, registers the device, returns tokens and the server-side permissions', async () => {
    const r = await login('officer');
    expect(r.accessToken.split('.').length).toBe(3); expect(r.refreshToken.length).toBeGreaterThan(40); expect(r.expiresIn).toBe(900);
    expect(r.user.roleName).toBe('Booking Officer'); expect(r.user.permissions.bookings.create).toBe(1);
    const d = await store.getDevice(DEV_A); expect(d.name).toBe('Front desk PC'); expect(d.platform).toBe('win32');
    expect((await auth.authenticate(r.accessToken)).username).toBe('officer');
  });

  it('wrong password and unknown user give exactly the same answer; usernames are case-insensitive', async () => {
    const a = await fails(login('officer', 'Wrong-Pass-1'), 'BAD_CREDENTIALS');
    const b = await fails(login('nobody', 'Wrong-Pass-1'), 'BAD_CREDENTIALS');
    expect(a.message).toBe(b.message); expect(a.status).toBe(b.status);
    expect((await login('OFFICER')).user.username).toBe('officer');
  });

  it('locks the account after 5 failures, tells how long, and unlocks by itself', async () => {
    for (let i = 0; i < 5; i++) await fails(login('officer', 'Wrong-Pass-1'), 'BAD_CREDENTIALS');
    const e = await fails(login('officer'), 'LOCKED');                     // even the right password is refused while locked
    expect(e.status).toBe(423); expect(e.retryAfterSec).toBe(900);
    T += 16 * 60000;
    expect((await login('officer')).user.username).toBe('officer');
    expect((await store.getUserByUsername('officer')).failedLogins).toBe(0);
  });

  it('a success resets the failure counter; deactivated users cannot log in', async () => {
    for (let i = 0; i < 4; i++) await fails(login('officer', 'Wrong-Pass-1'), 'BAD_CREDENTIALS');
    await login('officer');
    for (let i = 0; i < 4; i++) await fails(login('officer', 'Wrong-Pass-1'), 'BAD_CREDENTIALS');
    expect((await login('officer')).user.username).toBe('officer');       // 4 + 4 failures never reached 5 in a row
    await store.updateUser(ids.officer, { isActive: false });
    await fails(login('officer'), 'BAD_CREDENTIALS');
  });

  it('a legacy bcrypt password from the desktop app works once and is upgraded to scrypt', async () => {
    await login('legacy', 'Old-Desktop-Pw1');
    expect((await store.getUserByUsername('legacy')).passwordHash.startsWith('scrypt$')).toBe(true);
    await login('legacy', 'Old-Desktop-Pw1');                                // still works with the new hash
    await fails(login('legacy', 'Wrong-Pass-1'), 'BAD_CREDENTIALS');
  });

  it('access tokens: expire after 15 minutes, and a forged or foreign token is rejected', async () => {
    const r = await login('officer');
    T += 14 * 60000; await auth.authenticate(r.accessToken);
    T += 2 * 60000; await fails(auth.authenticate(r.accessToken), 'TOKEN_EXPIRED');
    T -= 2 * 60000;
    const foreign = signJwt({ sub: ids.owner, sid: 'x', did: DEV_A }, 'z'.repeat(48), { issuer: 'travel-erp', audience: 'travel-erp-desktop', ttlSec: 900, now: T });
    await fails(auth.authenticate(foreign), 'BAD_TOKEN');
    await fails(auth.authenticate('garbage'), 'BAD_TOKEN');
  });

  it('permissions come from the database on every request, never from the token: a change applies at once, a claim is ignored', async () => {
    const r = await login('officer');
    expect(auth.can(await auth.authenticate(r.accessToken), 'payments', 'create')).toBe(true);
    const perms = (await store.getRole(ids['Booking Officer'])).permissions; perms.payments = { view: 1, create: 0, edit: 0, delete: 0 };
    await store.setRolePermissions(ids['Booking Officer'], perms);
    expect(auth.can(await auth.authenticate(r.accessToken), 'payments', 'create')).toBe(false);   // same token, new rights
    // a token that CLAIMS owner rights but belongs to the officer's session is still just the officer
    const claim = signJwt({ sub: ids.officer, sid: (await store.listSessions(ids.officer))[0].id, did: DEV_A, role: 'Owner', permissions: { staff: { edit: 1 } } }, SECRET, { issuer: 'travel-erp', audience: 'travel-erp-desktop', ttlSec: 900, now: T });
    const p = await auth.authenticate(claim);
    expect(p.isOwner).toBe(false); expect(auth.can(p, 'staff', 'edit')).toBe(false);
    await fails((async () => auth.require(p, 'staff', 'edit'))(), 'FORBIDDEN');
  });

  it('the master prompt example: officer creates bookings but cannot delete payments; accountant manages payments but not staff; owner can do everything', async () => {
    const o = await auth.authenticate((await login('officer')).accessToken);
    expect(auth.can(o, 'bookings', 'create')).toBe(true); expect(auth.can(o, 'payments', 'delete')).toBe(false); expect(auth.hasCapability(o, 'view_profit')).toBe(false);
    const a = await auth.authenticate((await login('accountant')).accessToken);
    expect(auth.can(a, 'payments', 'create')).toBe(true); expect(auth.can(a, 'staff', 'view')).toBe(false);
    const w = await auth.authenticate((await login('owner')).accessToken);
    expect(auth.can(w, 'anything_added_later', 'delete')).toBe(true); expect(auth.hasCapability(w, 'view_staff_monitoring')).toBe(true);
  });

  it('refresh rotates the token; the old one is dead; a replay of the old one kills the whole session (theft detected)', async () => {
    const r1 = await login('officer');
    const r2 = await auth.refresh({ refreshToken: r1.refreshToken, deviceId: DEV_A });
    expect(r2.refreshToken).not.toBe(r1.refreshToken);
    await auth.authenticate(r2.accessToken);
    await fails(auth.refresh({ refreshToken: r1.refreshToken, deviceId: DEV_A }), 'BAD_REFRESH');   // replay of an already-used token
    await fails(auth.authenticate(r2.accessToken), 'SESSION_REVOKED');                                 // the legitimate session is revoked too
    await fails(auth.refresh({ refreshToken: r2.refreshToken, deviceId: DEV_A }), 'BAD_REFRESH');
    expect((await store.listAudit()).some((e) => e.action === 'auth.refresh_reuse_detected')).toBe(true);
  });

  it('refresh fails for another device, an unknown token, an expired token, a deactivated user', async () => {
    const r = await login('officer');
    await fails(auth.refresh({ refreshToken: r.refreshToken, deviceId: DEV_B }), 'BAD_REFRESH');
    await fails(auth.refresh({ refreshToken: 'nope', deviceId: DEV_A }), 'BAD_REFRESH');
    const r2 = await login('accountant'); T += 15 * 86400000;
    await fails(auth.refresh({ refreshToken: r2.refreshToken, deviceId: DEV_A }), 'BAD_REFRESH');
    T -= 15 * 86400000; const r3 = await login('readonly'); await store.updateUser(ids.ro, { isActive: false });
    await fails(auth.refresh({ refreshToken: r3.refreshToken, deviceId: DEV_A }), 'BAD_REFRESH');
  });

  it('logout ends the session at once', async () => {
    const r = await login('officer');
    await auth.logout({ refreshToken: r.refreshToken });
    await fails(auth.authenticate(r.accessToken), 'SESSION_REVOKED');
    await fails(auth.refresh({ refreshToken: r.refreshToken, deviceId: DEV_A }), 'BAD_REFRESH');
  });

  it('the Owner can revoke a device remotely: its sessions die immediately and it cannot sign in again; staff cannot do it', async () => {
    const officer = await login('officer');
    const owner = await auth.authenticate((await login('owner', 'Correct-Pass-1', { id: DEV_B, name: 'Owner laptop' })).accessToken);
    await fails(auth.revokeDevice(await auth.authenticate(officer.accessToken), DEV_A), 'FORBIDDEN');
    await auth.revokeDevice(owner, DEV_A);
    await fails(auth.authenticate(officer.accessToken), 'SESSION_REVOKED');
    await fails(login('officer'), 'DEVICE_REVOKED');
    await fails(login('accountant'), 'DEVICE_REVOKED');                   // the DEVICE is blocked, whoever signs in
    await auth.authenticate((await login('officer', 'Correct-Pass-1', { id: DEV_B, name: 'Other PC' })).accessToken);
    await fails(auth.revokeDevice(owner, '99999999-9999-4999-8999-999999999999'), 'NOT_FOUND');
  });

  it('deactivating a user ends all their sessions; nobody can deactivate themselves; only the Owner can touch the Owner', async () => {
    const officer = await login('officer');
    const admin = await auth.authenticate((await login('admin')).accessToken);
    await auth.setUserActive(admin, ids.officer, false);
    await fails(auth.authenticate(officer.accessToken), 'SESSION_REVOKED');
    await fails(auth.setUserActive(admin, ids.admin, false), 'FORBIDDEN');
    await fails(auth.setUserActive(admin, ids.owner, false), 'FORBIDDEN');
    await fails(auth.adminResetPassword(admin, ids.owner, 'Temp-Pass-12345'), 'FORBIDDEN');
    await auth.setUserActive(admin, ids.officer, true);
    await login('officer');
  });

  it('admin password reset: weak passwords refused, sessions ended, the person must change it at next login', async () => {
    const officer = await login('officer');
    const owner = await auth.authenticate((await login('owner')).accessToken);
    await fails(auth.adminResetPassword(owner, ids.officer, 'weak'), 'WEAK_PASSWORD');
    await auth.adminResetPassword(owner, ids.officer, 'Temp-Pass-12345');
    await fails(auth.authenticate(officer.accessToken), 'SESSION_REVOKED');
    const r = await login('officer', 'Temp-Pass-12345');
    expect(r.user.mustChangePassword).toBe(true);
    const p = await auth.authenticate(r.accessToken);
    await fails(auth.changePassword(p, { oldPassword: 'Temp-Pass-12345', newPassword: 'Temp-Pass-12345' }), 'WEAK_PASSWORD');
    await auth.changePassword(p, { oldPassword: 'Temp-Pass-12345', newPassword: 'My-Own-Pass-2026' });
    expect((await login('officer', 'My-Own-Pass-2026')).user.mustChangePassword).toBe(false);
    await fails(login('officer', 'Temp-Pass-12345'), 'BAD_CREDENTIALS');
  });

  it('changing a password needs the old one, applies the policy and signs out the person\'s OTHER devices', async () => {
    const a = await login('officer'); const b = await login('officer', 'Correct-Pass-1', { id: DEV_B, name: 'Laptop' });
    const pb = await auth.authenticate(b.accessToken);
    await fails(auth.changePassword(pb, { oldPassword: 'Wrong-Pass-1', newPassword: 'My-Own-Pass-2026' }), 'BAD_CREDENTIALS');
    await fails(auth.changePassword(pb, { oldPassword: 'Correct-Pass-1', newPassword: 'short' }), 'WEAK_PASSWORD');
    await auth.changePassword(pb, { oldPassword: 'Correct-Pass-1', newPassword: 'My-Own-Pass-2026' });
    await fails(auth.authenticate(a.accessToken), 'SESSION_REVOKED');
    await auth.authenticate(b.accessToken);                                // the device that changed it stays signed in
  });

  it('every security event is in a tamper-evident audit log, and no password or token ever appears in it', async () => {
    const r = await login('officer');
    await fails(login('officer', 'Wrong-Pass-1'), 'BAD_CREDENTIALS');
    await auth.logout({ refreshToken: r.refreshToken });
    const log = await store.listAudit();
    expect(log.map((e) => e.action)).toEqual(['auth.login', 'auth.login_failed', 'auth.logout']);
    expect(verifyChain(log)).toEqual({ ok: true });
    const text = JSON.stringify(log);
    for (const secret of ['Correct-Pass-1', 'Wrong-Pass-1', r.refreshToken, r.accessToken]) expect(text.includes(secret)).toBe(false);
    store._tamperAudit(1, { action: 'nothing_happened' });
    expect(verifyChain(await store.listAudit()).ok).toBe(false);
  });

  it('a device id that is not a UUID is replaced by a fresh one the client should store', async () => {
    const r = await login('officer', 'Correct-Pass-1', { id: 'not-a-uuid; DROP TABLE', name: 'x'.repeat(500) });
    expect(r.deviceId).toMatch(/^[0-9a-f-]{36}$/);
    expect((await store.getDevice(r.deviceId)).name.length).toBe(80);
  });
});
