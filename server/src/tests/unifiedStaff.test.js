const bcrypt = require('bcryptjs');
const { createMemoryStore } = require('../database/memoryStore');
const { createAuthService } = require('../services/authService');
const { createStaffService } = require('../services/staffService');
const { createDispatcher } = require('../http/dispatch');
const { seedRoles } = require('../services/bootstrap');
const { hashPassword } = require('../security/password');
const { verifyChain } = require('../security/auditChain');
const { MODULES } = require('../security/modules');

/**
 * Unified staff identity (one account for desktop and server): offline registration with a desktop-proposed UUID, idempotent retries,
 * id / user-name conflicts, profile edits, session revocation, versioned role rights. Runs against the memory store; the PostgreSQL
 * side of the same store methods is covered by storeContract.js (PG_TEST_URL).
 */
const FAST = { N: 1024, r: 8, p: 1 };
const dev = (n) => `${String(n).repeat(8)}-${String(n).repeat(4)}-4${String(n).repeat(3)}-8${String(n).repeat(3)}-${String(n).repeat(12)}`;
const UID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';

describe('unified staff identity on the server', () => {
  let store; let auth; let staff; let roles; let T; let owner; let manager; let http;
  const login = async (u, n, pw = 'Correct-Pass-1') => auth.authenticate((await auth.login({ username: u, password: pw, device: { id: dev(n) } })).accessToken);
  const fails = async (p, code) => { let e; try { await p; } catch (x) { e = x; } expect(e && e.code).toBe(code); return e; };

  beforeEach(async () => {
    T = Date.parse('2026-12-01T09:00:00Z'); store = createMemoryStore();
    auth = createAuthService({ store, now: () => T, legacyVerify: (p, h) => bcrypt.compare(p, h), config: { jwtSecret: 'unified'.repeat(8), hashParams: FAST } });
    staff = createStaffService({ store, auth, now: () => T, hashParams: FAST });
    roles = await seedRoles(store);
    const mk = (u, r) => store.createUser({ username: u, fullName: u, roleId: roles[r], passwordHash: hashPassword('Correct-Pass-1', FAST) });
    await mk('owner', 'Owner'); await mk('manager', 'Manager');
    owner = await login('owner', 1); manager = await login('manager', 2);
    http = createDispatcher({ auth, store, staff, config: { requireHttps: false, loginRatePerMinute: 1000 }, now: () => T });
  });

  it('profile edits are audited; only the Owner edits the Owner; bad e-mail refused', async () => {
    const { id } = await staff.createUser(owner, { username: 'sara', fullName: 'Sara', roleId: roles['Sales Agent'], temporaryPassword: 'Temp-Pass-2026' });
    await staff.updateProfile(owner, id, { fullName: 'Sara Khan', email: 'sara@agency.pk', phone: '0300' });
    expect(await store.getUserById(id)).toMatchObject({ fullName: 'Sara Khan', email: 'sara@agency.pk', phone: '0300', username: 'sara' });
    await fails(staff.updateProfile(owner, id, { email: 'not-an-email' }), 'VALIDATION');
    const admin = await store.createUser({ username: 'admin', fullName: 'Admin', roleId: roles.Administrator, passwordHash: hashPassword('Correct-Pass-1', FAST) });
    const adminP = await login('admin', 4);
    await fails(staff.updateProfile(adminP, (await store.getUserByUsername('owner')).id, { fullName: 'Hacked' }), 'FORBIDDEN');
    await fails(staff.updateProfile(manager, id, { fullName: 'X' }), 'FORBIDDEN');
    expect(admin).toBeTruthy();
    const audit = await store.listAudit(); expect(audit.some((a) => a.action === 'user.profile_changed' && a.entity_id === id)).toBe(true); expect(verifyChain(audit).ok).toBe(true);
  });

  it('revoke sessions: every device of that person is signed out at once; the list shows sessions with device names, never tokens', async () => {
    const { id } = await staff.createUser(owner, { username: 'sara', fullName: 'Sara', roleId: roles['Sales Agent'], temporaryPassword: 'Temp-Pass-2026' });
    await store.updateUser(id, { mustChangePassword: false });
    const s1 = await auth.login({ username: 'sara', password: 'Temp-Pass-2026', device: { id: dev(8), name: 'Front desk' } });
    await auth.login({ username: 'sara', password: 'Temp-Pass-2026', device: { id: dev(9), name: 'Laptop' } });
    const list = await auth.listUserSessions(owner, id);
    expect(list.map((s) => s.deviceName).sort()).toEqual(['Front desk', 'Laptop']); expect(JSON.stringify(list)).not.toMatch(/token/i);
    const users = await staff.listUsers(owner); expect(users.find((u) => u.id === id)).toMatchObject({ activeSessions: 2, deviceCount: 2 });
    expect(await auth.revokeUserSessions(owner, id)).toEqual({ revoked: 2 });
    await fails(auth.authenticate(s1.accessToken), 'SESSION_REVOKED');
    await fails(auth.revokeUserSessions(manager, id), 'FORBIDDEN');
  });

  it('role rights are versioned: each change raises the version the desktop compares its offline snapshot with', async () => {
    const id = roles['Sales Agent'];
    const before = await store.getRole(id); expect(before.permissionVersion).toBe(1);
    const grid = Object.fromEntries(MODULES.map((m) => [m, { view: m === 'leads' ? 1 : 0, create: 0, edit: 0, delete: 0 }]));
    expect(await staff.updateRole(owner, id, { permissions: grid, capabilities: [] })).toEqual({ permissionVersion: 2 });
    expect((await store.getAccess((await staff.createUser(owner, { username: 'version2', fullName: 'V', roleId: id, temporaryPassword: 'Temp-Pass-2026' })).id)).permissionVersion).toBe(2);
    const a = (await store.listAudit()).find((x) => x.action === 'role.permissions_changed'); expect(a.detail.version).toBe(2);
  });

  it('rejects offline registration and accepts server-created accounts with session controls', async () => {
    const tok = (await auth.login({ username: 'owner', password: 'Correct-Pass-1', device: { id: dev(1) } })).accessToken;
    const call = (method, path, body, t = tok) => http.dispatch({ method, path, body, headers: t ? { authorization: `Bearer ${t}` } : {} });
    const body = { id: UID, username: 'bilal', fullName: 'Bilal', roleId: roles['Sales Agent'], passwordHash: bcrypt.hashSync('Offline-Pass-9', 4), registeredVia: 'desktop_offline', mustChangePassword: false };
    expect((await call('POST','/api/users',body)).status).toBe(400);
    const data={username:body.username,fullName:body.fullName,roleId:body.roleId,temporaryPassword:'Temp-Pass-2026'};
    const created=await call('POST','/api/users',data);
    expect(created.status).toBe(201);
    const staffId=created.body.id;expect(staffId).not.toBe(UID);
    expect((await call('POST','/api/users',data)).status).toBe(409);
    expect((await call('POST', `/api/users/${staffId}/profile`, { fullName: 'Bilal Ahmed' })).status).toBe(200);
    expect((await call('GET', `/api/users/${staffId}/sessions`)).body).toEqual({ sessions: [] });
    expect((await call('POST', `/api/users/${staffId}/revoke-sessions`)).body).toEqual({ revoked: 0 });
    expect((await call('GET', `/api/users/${staffId}/sessions`, undefined, null)).status).toBe(401);
    expect((await call('POST', '/api/users/not-a-uuid/revoke-sessions')).status).toBe(400);
    const me = (await call('GET', '/api/auth/me')).body.user; expect(me).toMatchObject({ username: 'owner', isOwner: true, permissionVersion: 1 }); expect(me.roleId).toBe(roles.Owner);
  });
});
