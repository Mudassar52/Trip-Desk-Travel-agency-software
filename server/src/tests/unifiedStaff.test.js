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

  it('a desktop registers a person it created offline: same UUID, same password (bcrypt verifier, upgraded to scrypt at first sign-in)', async () => {
    const hash = bcrypt.hashSync('Offline-Pass-9', 10);
    const r = await staff.createUser(owner, { id: UID, username: 'Bilal', fullName: 'Bilal Ahmed', roleId: roles['Sales Agent'], passwordHash: hash, mustChangePassword: false, registeredVia: 'desktop_offline', registeredDeviceId: dev(7) });
    expect(r).toEqual({ id: UID, existing: false });
    const u = await store.getUserById(UID);
    expect(u).toMatchObject({ username: 'bilal', registeredVia: 'desktop_offline', registeredDeviceId: dev(7), mustChangePassword: false });
    const p = await login('bilal', 3, 'Offline-Pass-9');                                     // the very same password works on the server
    expect(p.userId).toBe(UID); expect(p.roleName).toBe('Sales Agent'); expect(p.roleId).toBe(roles['Sales Agent']); expect(p.permissionVersion).toBe(1);
    expect((await store.getUserById(UID)).passwordHash).toMatch(/^scrypt\$/);                // upgraded on first sign-in
    expect((await store.getUserById(UID)).lastLoginAt).toBe(new Date(T).toISOString());
  });

  it('a retried registration (lost answer) returns the SAME account; it never creates a second one', async () => {
    const body = { id: UID, username: 'bilal', fullName: 'Bilal', roleId: roles['Sales Agent'], passwordHash: bcrypt.hashSync('Offline-Pass-9', 4), registeredVia: 'desktop_offline' };
    await staff.createUser(owner, body);
    expect(await staff.createUser(owner, body)).toEqual({ id: UID, existing: true });
    expect(await staff.createUser(owner, { ...body, username: 'BILAL' })).toEqual({ id: UID, existing: true });
    expect((await store.listUsers()).filter((u) => u.username === 'bilal')).toHaveLength(1);
    // two registrations at the same moment (two desktops retrying): exactly one row
    const [a, b] = await Promise.all([staff.createUser(owner, { ...body, id: dev(5), username: 'twin' }), staff.createUser(owner, { ...body, id: dev(5), username: 'twin' })]);
    expect([a.existing, b.existing].sort()).toEqual([false, true]);
    expect((await store.listUsers()).filter((u) => u.username === 'twin')).toHaveLength(1);
  });

  it('conflicts are refused, nothing is created: the UUID belongs to someone else, or the user name is taken by another UUID', async () => {
    await staff.createUser(owner, { id: UID, username: 'bilal', fullName: 'Bilal', roleId: roles['Sales Agent'], temporaryPassword: 'Temp-Pass-2026' });
    const e1 = await fails(staff.createUser(owner, { id: UID, username: 'someone', fullName: 'X', roleId: roles['Sales Agent'], temporaryPassword: 'Temp-Pass-2026' }), 'ID_CONFLICT'); expect(e1.status).toBe(409);
    const e2 = await fails(staff.createUser(owner, { id: dev(6), username: 'Bilal', fullName: 'X', roleId: roles['Sales Agent'], temporaryPassword: 'Temp-Pass-2026' }), 'VALIDATION'); expect(e2.status).toBe(409);
    expect(await store.getUserById(dev(6))).toBeUndefined();
    expect((await store.listUsers()).length).toBe(3);
  });

  it('a password hash is accepted only from a desktop registration, only as bcrypt, never together with a password; the Owner role is never given', async () => {
    const base = { username: 'zed', fullName: 'Zed', roleId: roles['Sales Agent'] };
    await fails(staff.createUser(owner, { ...base, passwordHash: bcrypt.hashSync('x', 4) }), 'VALIDATION');                                           // registeredVia server
    await fails(staff.createUser(owner, { ...base, registeredVia: 'desktop_offline', passwordHash: 'scrypt$1$1$1$a$b' }), 'VALIDATION');          // not bcrypt
    await fails(staff.createUser(owner, { ...base, registeredVia: 'desktop_offline', passwordHash: bcrypt.hashSync('x', 4), temporaryPassword: 'Temp-Pass-2026' }), 'VALIDATION');
    await fails(staff.createUser(owner, { ...base, id: 'not-a-uuid', temporaryPassword: 'Temp-Pass-2026' }), 'VALIDATION');
    await fails(staff.createUser(owner, { ...base, roleId: roles.Owner, registeredVia: 'desktop_offline', passwordHash: bcrypt.hashSync('x', 4) }), 'FORBIDDEN');
    // a Manager (staff: view only) cannot register anyone, offline-created or not
    await fails(staff.createUser(manager, { ...base, registeredVia: 'desktop_offline', passwordHash: bcrypt.hashSync('x', 4) }), 'FORBIDDEN');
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

  it('over HTTP: registration answers 201 the first time and 200 (existing) on a retry; new routes need a session and the right permission', async () => {
    const tok = (await auth.login({ username: 'owner', password: 'Correct-Pass-1', device: { id: dev(1) } })).accessToken;
    const call = (method, path, body, t = tok) => http.dispatch({ method, path, body, headers: t ? { authorization: `Bearer ${t}` } : {} });
    const body = { id: UID, username: 'bilal', fullName: 'Bilal', roleId: roles['Sales Agent'], passwordHash: bcrypt.hashSync('Offline-Pass-9', 4), registeredVia: 'desktop_offline', mustChangePassword: false };
    expect((await call('POST', '/api/users', body)).status).toBe(201);
    const again = await call('POST', '/api/users', body); expect(again.status).toBe(200); expect(again.body).toEqual({ id: UID, existing: true });
    expect((await call('POST', `/api/users/${UID}/profile`, { fullName: 'Bilal Ahmed' })).status).toBe(200);
    expect((await call('GET', `/api/users/${UID}/sessions`)).body).toEqual({ sessions: [] });
    expect((await call('POST', `/api/users/${UID}/revoke-sessions`)).body).toEqual({ revoked: 0 });
    expect((await call('GET', `/api/users/${UID}/sessions`, undefined, null)).status).toBe(401);
    expect((await call('POST', '/api/users/not-a-uuid/revoke-sessions')).status).toBe(400);
    const me = (await call('GET', '/api/auth/me')).body.user; expect(me).toMatchObject({ username: 'owner', isOwner: true, permissionVersion: 1 }); expect(me.roleId).toBe(roles.Owner);
  });
});
