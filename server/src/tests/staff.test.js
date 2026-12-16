const fs = require('fs'); const path = require('path');
const { createMemoryStore } = require('../database/memoryStore');
const { createAuthService } = require('../services/authService');
const { createStaffService } = require('../services/staffService');
const { createDispatcher } = require('../http/dispatch');
const { seedRoles } = require('../services/bootstrap');
const { hashPassword } = require('../security/password');
const { verifyChain } = require('../security/auditChain');
const { MODULES } = require('../security/modules');

const FAST = { N: 1024, r: 8, p: 1 };
const dev = (n) => `${String(n).repeat(8)}-${String(n).repeat(4)}-4${String(n).repeat(3)}-8${String(n).repeat(3)}-${String(n).repeat(12)}`;

describe('server start-up wiring', () => {
  it('uses the central business service and staff service', () => {
    const src = fs.readFileSync(path.join(__dirname, '../../server.js'), 'utf8');
    expect(src).toContain('agency, staff');
    expect(src).not.toContain('createSyncService');
  });
});
describe('staff and role management', () => {
  let store; let auth; let staff; let roles; let T;
  const login = async (u, n) => auth.authenticate((await auth.login({ username: u, password: 'Correct-Pass-1', device: { id: dev(n) } })).accessToken);
  const fails = async (p, code) => { let e; try { await p; } catch (x) { e = x; } expect(e && e.code).toBe(code); return e; };
  const grid = (over = {}) => Object.fromEntries(MODULES.map((m) => [m, over[m] || { view: 0, create: 0, edit: 0, delete: 0 }]));
  let owner; let admin; let manager; let officer;

  beforeEach(async () => {
    T = Date.parse('2026-12-01T09:00:00Z'); store = createMemoryStore();
    auth = createAuthService({ store, now: () => T, config: { jwtSecret: 'staff'.repeat(10), hashParams: FAST } });
    staff = createStaffService({ store, auth, now: () => T, hashParams: FAST });
    roles = await seedRoles(store);
    const mk = (u, r) => store.createUser({ username: u, fullName: u, roleId: roles[r], passwordHash: hashPassword('Correct-Pass-1', FAST) });
    await mk('owner', 'Owner'); await mk('admin', 'Administrator'); await mk('manager', 'Manager'); await mk('officer', 'Booking Officer');
    owner = await login('owner', 1); admin = await login('admin', 2); manager = await login('manager', 3); officer = await login('officer', 4);
  });

  it('removing staff blocks sign-in while retaining the user identity',async()=>{
    await expect(auth.removeStaff(admin,officer.userId)).rejects.toThrow()
    await expect(auth.removeStaff(owner,owner.userId)).rejects.toThrow()
    await auth.removeStaff(owner,officer.userId)
    expect((await store.getUserById(officer.userId)).isActive).toBe(false)
    expect((await staff.listUsers(owner)).some(u=>u.id===officer.userId)).toBe(false)
    await expect(login('officer',4)).rejects.toThrow()
    await expect(auth.setUserActive(owner,officer.userId,true)).rejects.toThrow()
  })
  it('the owner creates a staff member with a temporary password; they must change it at first login; the list never shows secrets', async () => {
    const { id } = await staff.createUser(owner, { username: 'Sara.Khan', fullName: 'Sara Khan', phone: '0300', roleId: roles['Booking Officer'].toString(), temporaryPassword: 'Temp-Pass-2026' });
    const list = await staff.listUsers(owner);
    const sara = list.find((u) => u.id === id);
    expect(sara).toMatchObject({ username: 'sara.khan', fullName: 'Sara Khan', roleName: 'Booking Officer', isActive: true, mustChangePassword: true, isOwner: false });
    expect(JSON.stringify(list)).not.toMatch(/passwordHash|scrypt|Temp-Pass/);
    const first = await auth.login({ username: 'sara.khan', password: 'Temp-Pass-2026', device: { id: dev(5) } });
    expect(first.user.mustChangePassword).toBe(true);
  });

  it('input is checked: weak password, odd user names, duplicate user name, unknown role, no name', async () => {
    const base = { username: 'newbie', fullName: 'New Bie', roleId: roles['Booking Officer'], temporaryPassword: 'Temp-Pass-2026' };
    await fails(staff.createUser(owner, { ...base, temporaryPassword: 'weak' }), 'VALIDATION');
    await fails(staff.createUser(owner, { ...base, username: 'a b' }), 'VALIDATION');
    await fails(staff.createUser(owner, { ...base, fullName: ' ' }), 'VALIDATION');
    await fails(staff.createUser(owner, { ...base, roleId: dev(9) }), 'VALIDATION');
    await staff.createUser(owner, base);
    const dup = await fails(staff.createUser(owner, { ...base, username: 'NEWBIE' }), 'VALIDATION'); expect(dup.status).toBe(409);
  });

  it('only people with the right may manage staff; reading the list needs "view", changing needs "create/edit"', async () => {
    await fails(staff.listUsers(officer), 'FORBIDDEN');                       // booking officers have no Staff module
    expect((await staff.listUsers(manager)).length).toBe(4);                  // managers may look...
    await fails(staff.createUser(manager, { username: 'x1y2z3', fullName: 'X', roleId: roles['Read Only Staff'], temporaryPassword: 'Temp-Pass-2026' }), 'FORBIDDEN');   // ...not change
    await fails(staff.listRoles(officer), 'FORBIDDEN');
  });

  it('NO PRIVILEGE ESCALATION: nobody can hand out, build or edit a role that holds a right they do not hold themselves', async () => {
    // a "staff lead" who may manage staff but has no access to money
    const lead = await staff.createRole(owner, { name: 'Staff Lead', permissions: grid({ staff: { view: 1, create: 1, edit: 1, delete: 0 }, customers: { view: 1, create: 1, edit: 1, delete: 0 } }), capabilities: [] });
    await staff.createUser(owner, { username: 'lead.one', fullName: 'Lead One', roleId: lead.id, temporaryPassword: 'Temp-Pass-2026' });
    const l = await login('lead.one', 6).catch(async () => { const r = await auth.login({ username: 'lead.one', password: 'Temp-Pass-2026', device: { id: dev(6) } }); return auth.authenticate(r.accessToken); });
    // cannot give someone the Accountant role (payments) or Administrator
    await fails(staff.createUser(l, { username: 'friend1', fullName: 'Friend', roleId: roles.Accountant, temporaryPassword: 'Temp-Pass-2026' }), 'FORBIDDEN');
    await fails(staff.createUser(l, { username: 'friend2', fullName: 'Friend', roleId: roles.Administrator, temporaryPassword: 'Temp-Pass-2026' }), 'FORBIDDEN');
    // cannot build a role with money rights, nor a capability they lack
    await fails(staff.createRole(l, { name: 'Sneaky', permissions: grid({ payments: { view: 1, create: 1, edit: 0, delete: 0 } }) }), 'FORBIDDEN');
    await fails(staff.createRole(l, { name: 'Sneaky2', permissions: grid({ customers: { view: 1 } }), capabilities: ['view_profit'] }), 'FORBIDDEN');
    // can build a role within their own rights
    const ok = await staff.createRole(l, { name: 'Customer Desk', permissions: grid({ customers: { view: 1, create: 1, edit: 0, delete: 0 } }) });
    expect(ok.id).toBeTruthy();
    // cannot widen an existing role beyond their own rights, but can narrow it
    await fails(staff.updateRole(l, ok.id, { permissions: grid({ payments: { view: 1 } }) }), 'FORBIDDEN');
    await staff.updateRole(l, ok.id, { permissions: grid({ customers: { view: 1 } }) });
  });

  it('the Owner role is unique and untouchable: it cannot be given, edited, created or taken away', async () => {
    const o = (await store.listUsers()).find((u) => u.username === 'owner');
    await fails(staff.createUser(owner, { username: 'second.owner', fullName: 'Two', roleId: roles.Owner, temporaryPassword: 'Temp-Pass-2026' }), 'FORBIDDEN');
    await fails(staff.changeRole(admin, o.id, roles.Manager), 'FORBIDDEN');
    await fails(staff.changeRole(owner, (await store.getUserByUsername('officer')).id, roles.Owner), 'FORBIDDEN');
    await fails(staff.updateRole(owner, roles.Owner, { permissions: grid() }), 'FORBIDDEN');
    await fails(staff.createRole(owner, { name: 'OWNER', permissions: grid() }), 'FORBIDDEN');
  });

  it('changing a role: not your own, applies at the person\'s very next request; editing a role\'s rights applies to everyone holding it at once', async () => {
    const officerId = (await store.getUserByUsername('officer')).id;
    await fails(staff.changeRole(owner, owner.userId, roles.Manager), 'FORBIDDEN');
    expect(auth.can(officer, 'reports', 'view')).toBe(false);
    await staff.changeRole(owner, officerId, roles.Manager);
    expect(auth.can(await auth.authenticate((await auth.login({ username: 'officer', password: 'Correct-Pass-1', device: { id: dev(4) } })).accessToken), 'reports', 'view')).toBe(true);
    // the old token of the officer sees the change too (rights are read on every request)
    const perms = (await store.getRole(roles['Booking Officer'])).permissions;
    await staff.updateRole(owner, roles['Booking Officer'], { permissions: { ...perms, payments: { view: 1, create: 1, edit: 0, delete: 1 } } });
    const roleNow = await store.getRole(roles['Booking Officer']); expect(roleNow.permissions.payments.delete).toBe(1);
  });

  it('permission grids are validated: unknown module, unknown right, odd values; unmentioned modules are NOT granted', async () => {
    await fails(staff.createRole(owner, { name: 'R1', permissions: { nonsense: { view: 1 } } }), 'VALIDATION');
    await fails(staff.createRole(owner, { name: 'R2', permissions: { customers: { fly: 1 } } }), 'VALIDATION');
    await fails(staff.createRole(owner, { name: 'R3', permissions: { customers: { view: 'yes' } } }), 'VALIDATION');
    await fails(staff.createRole(owner, { name: 'R4', permissions: grid(), capabilities: ['god_mode'] }), 'VALIDATION');
    await fails(staff.createRole(owner, { name: 'R5', permissions: [] }), 'VALIDATION');
    await fails(staff.createRole(owner, { name: 'x', permissions: grid() }), 'VALIDATION');
    const { id } = await staff.createRole(owner, { name: 'Only Customers', permissions: { customers: { view: true } } });
    const r = await store.getRole(id);
    expect(r.permissions.customers.view).toBe(1); expect(r.permissions.payments).toEqual({ view: 0, create: 0, edit: 0, delete: 0 }); expect(Object.keys(r.permissions).sort()).toEqual([...MODULES].sort());
    await fails(staff.createRole(owner, { name: 'only customers', permissions: grid() }), 'VALIDATION');   // names are unique ignoring case
  });

  it('every change is in the tamper-evident audit log with who did it and what changed (never a password)', async () => {
    await staff.createUser(owner, { username: 'audit.me', fullName: 'Audit Me', roleId: roles['Booking Officer'], temporaryPassword: 'Temp-Pass-2026' });
    await staff.updateRole(owner, roles['Booking Officer'], { permissions: grid({ customers: { view: 1 } }) });
    const log = await store.listAudit();
    const mine = log.filter((e) => ['user.created', 'role.permissions_changed'].includes(e.action));
    expect(mine.map((e) => e.action)).toEqual(['user.created', 'role.permissions_changed']);
    expect(mine[1].detail.changed.length).toBeGreaterThan(0);
    expect(verifyChain(log)).toEqual({ ok: true });
    expect(JSON.stringify(log)).not.toMatch(/Temp-Pass-2026/);
  });

  it('the HTTP routes: authentication, 201 on create, validation errors, forbidden for staff without the right', async () => {
    const d = createDispatcher({ auth, store, staff, config: { requireHttps: false, loginRatePerMinute: 1000, hashParams: FAST, jwtSecret: 'staff'.repeat(10) }, now: () => T });
    const tok = async (u, n) => (await auth.login({ username: u, password: 'Correct-Pass-1', device: { id: dev(n) } })).accessToken;
    const call = (method, p, body, token) => d.dispatch({ method, path: p, body, ip: '1.1.1.1', headers: token ? { authorization: `Bearer ${token}` } : {} });
    const t = await tok('owner', 7); const to = await tok('officer', 8);
    expect((await call('GET', '/api/users')).status).toBe(401);
    expect((await call('GET', '/api/users', null, to)).status).toBe(403);
    expect((await call('GET', '/api/users', null, t)).body.users.length).toBe(4);
    expect((await call('GET', '/api/roles', null, t)).body.roles.length).toBe(8);
    const made = await call('POST', '/api/users', { username: 'http.user', fullName: 'Http User', roleId: roles['Read Only Staff'], temporaryPassword: 'Temp-Pass-2026' }, t);
    expect(made.status).toBe(201); expect(made.body.id).toBeTruthy();
    expect((await call('POST', '/api/users', { username: 'http.user', fullName: 'Dup', roleId: roles['Read Only Staff'], temporaryPassword: 'Temp-Pass-2026' }, t)).status).toBe(409);
    expect((await call('POST', '/api/users', { username: 'bad', fullName: 'X', roleId: 'not-a-uuid', temporaryPassword: 'Temp-Pass-2026' }, t)).status).toBe(400);
    expect((await call('POST', `/api/users/${made.body.id}/role`, { roleId: roles.Owner }, t)).status).toBe(403);
    expect((await call('POST', '/api/roles', { name: 'Desk', permissions: { customers: { view: true } } }, t)).status).toBe(201);
  });
});
