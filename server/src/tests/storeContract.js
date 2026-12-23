const { verifyChain } = require('../security/auditChain');

/**
 * Behaviour every Store implementation must have. Run against the memory store always, and against PostgreSQL when PG_TEST_URL is set.
 * `make()` -> a fresh, empty store.
 */
function storeContract(name, make) {
  describe(`store contract: ${name}`, () => {
    let s; let role; let user;
    const DEV = '11111111-1111-4111-8111-111111111111';
    const T = '2026-12-01T09:00:00.000Z';
    beforeEach(async () => {
      s = await make();
      role = await s.createRole({ name: 'Booking Officer', permissions: { bookings: { view: 1, create: 1, edit: 1, delete: 0 }, payments: { view: 1, create: 0, edit: 0, delete: 0 } }, capabilities: ['x'] });
      user = await s.createUser({ username: 'Ali', fullName: 'Ali Raza', passwordHash: 'h', roleId: role });
    });

    it('usernames are unique ignoring case, and read back lower-cased', async () => {
      expect((await s.getUserByUsername('ALI')).id).toBe(user);
      await expect(s.createUser({ username: 'aLi', fullName: 'x', passwordHash: 'h', roleId: role })).rejects.toThrow(/already exists/);
      expect(await s.getUserByUsername('nobody')).toBeUndefined();
    });
    it('role names are unique; access = role permissions + capabilities; changes apply at once', async () => {
      await expect(s.createRole({ name: 'booking officer' })).rejects.toThrow(/already exists/);
      const a = await s.getAccess(user);
      expect(a.roleName).toBe('Booking Officer'); expect(a.isOwner).toBe(false); expect(!!a.permissions.bookings.create).toBe(true); expect(!!a.permissions.payments.create).toBe(false); expect(a.capabilities).toEqual(['x']);
      await s.setRolePermissions(role, { payments: { view: 1, create: 1, edit: 0, delete: 0 } });
      const b = await s.getAccess(user); expect(!!b.permissions.payments.create).toBe(true); expect(b.permissions.bookings).toBeUndefined();
    });
    it('finds a role by name ignoring case and counts the users holding it', async () => {
      expect((await s.findRoleByName('BOOKING officer')).id).toBe(role);
      expect(await s.findRoleByName('nope')).toBeUndefined();
      expect(await s.countUsersWithRole(role)).toBe(1);
      const empty = await s.createRole({ name: 'Empty' }); expect(await s.countUsersWithRole(empty)).toBe(0);
    });
    it('lists users with their role, lists roles with their rights, and replaces a role\'s capabilities', async () => {
      const list = await s.listUsers();
      expect(list.map((u) => ({ username: u.username, roleName: u.roleName, isOwner: u.isOwner }))).toEqual([{ username: 'ali', roleName: 'Booking Officer', isOwner: false }]);
      const roles = await s.listRoles();
      expect(roles.map((r) => r.name)).toEqual(['Booking Officer']);
      expect(!!roles[0].permissions.bookings.create).toBe(true);
      await s.setRoleCapabilities(role, ['view_profit', 'export_reports']);
      expect((await s.getAccess(user)).capabilities.sort()).toEqual(['export_reports', 'view_profit']);
      await s.setRoleCapabilities(role, []);
      expect((await s.getAccess(user)).capabilities).toEqual([]);
    });
    it('unified identity: a proposed id is kept, a second user with the same id is refused, the role version rises with each change', async () => {
      const id = '44444444-4444-4444-8444-444444444444';
      expect(await s.createUser({ id, username: 'Offline.One', fullName: 'O', passwordHash: 'h', roleId: role, registeredVia: 'desktop_offline', registeredDeviceId: DEV })).toBe(id);
      expect(await s.getUserById(id)).toMatchObject({ username: 'offline.one', registeredVia: 'desktop_offline', registeredDeviceId: DEV, lastLoginAt: null });
      await expect(s.createUser({ id, username: 'other', fullName: 'O', passwordHash: 'h', roleId: role })).rejects.toThrow(/user id already exists/i);
      await expect(s.createUser({ username: 'OFFLINE.one', fullName: 'O', passwordHash: 'h', roleId: role })).rejects.toThrow(/username already exists/i);
      expect((await s.getAccess(user)).permissionVersion).toBe(1); expect((await s.getAccess(user)).roleId).toBe(role);
      expect(await s.replaceRoleAccess(role, { payments: { view: 1, create: 0, edit: 0, delete: 0 } }, ['view_profit'])).toBe(2);
      const a = await s.getAccess(user); expect(a.permissionVersion).toBe(2); expect(a.capabilities).toEqual(['view_profit']); expect(a.permissions.bookings).toBeUndefined();
      expect((await s.getRole(role)).permissionVersion).toBe(2);
      await s.updateUser(user, { lastLoginAt: T }); expect((await s.getUserById(user)).lastLoginAt).toBe(T);
      const listed = (await s.listUsers()).find((u) => u.id === user); expect(listed.activeSessions).toBe(0); expect(listed.deviceCount).toBe(0);
    });
    it('updates user fields', async () => {
      await s.updateUser(user, { failedLogins: 3, lockedUntil: T, mustChangePassword: true, isActive: false });
      const u = await s.getUserById(user);
      expect(u.failedLogins).toBe(3); expect(u.lockedUntil).toBe(T); expect(u.mustChangePassword).toBe(true); expect(u.isActive).toBe(false);
      await s.updateUser(user, { lockedUntil: null }); expect((await s.getUserById(user)).lockedUntil).toBeNull();
    });
    it('devices: first registration, later refresh of name and last seen; revoking ends that device\'s sessions only', async () => {
      const d = await s.upsertDevice({ id: DEV, name: 'Front desk', platform: 'win32', ip: '1.1.1.1', now: T });
      expect(d.firstSeenAt).toBe(T); expect(d.revokedAt).toBeNull();
      const d2 = await s.upsertDevice({ id: DEV, name: '', platform: '', ip: null, now: '2026-12-01T10:00:00.000Z' });
      expect(d2.name).toBe('Front desk'); expect(d2.firstSeenAt).toBe(T); expect(d2.lastSeenAt).toBe('2026-12-01T10:00:00.000Z');
      const other = '22222222-2222-4222-8222-222222222222';
      await s.upsertDevice({ id: other, name: 'Laptop', platform: 'win32', now: T });
      const s1 = { id: '33333333-3333-4333-8333-333333333333', userId: user, deviceId: DEV, createdAt: T, lastSeenAt: T };
      const s2 = { id: '44444444-4444-4444-8444-444444444444', userId: user, deviceId: other, createdAt: T, lastSeenAt: T };
      await s.createSession(s1); await s.createSession(s2);
      await s.revokeDevice(DEV, '2026-12-01T11:00:00.000Z');
      expect((await s.getDevice(DEV)).revokedAt).toBe('2026-12-01T11:00:00.000Z');
      expect((await s.getSession(s1.id)).revokedReason).toBe('device_revoked'); expect((await s.getSession(s2.id)).revokedAt).toBeNull();
      expect((await s.listDevices()).length).toBe(2);
    });
    it('sessions: revoke keeps the first reason; revoking all of a user\'s sessions; a malformed id is just "not found"', async () => {
      await s.upsertDevice({ id: DEV, name: 'PC', now: T });
      const a = { id: '33333333-3333-4333-8333-333333333333', userId: user, deviceId: DEV, createdAt: T, lastSeenAt: T };
      const b = { id: '44444444-4444-4444-8444-444444444444', userId: user, deviceId: DEV, createdAt: T, lastSeenAt: T };
      await s.createSession(a); await s.createSession(b);
      await s.revokeSession(a.id, T, 'logout'); await s.revokeSession(a.id, '2027-01-01T00:00:00.000Z', 'other');
      expect((await s.getSession(a.id)).revokedReason).toBe('logout');
      await s.revokeUserSessions(user, T, 'user_deactivated');
      expect((await s.getSession(b.id)).revokedReason).toBe('user_deactivated');
      expect((await s.listSessions(user)).length).toBe(2);
      expect(await s.getSession('not-a-uuid')).toBeUndefined();
    });
    it('refresh tokens: exactly ONE concurrent use wins', async () => {
      await s.upsertDevice({ id: DEV, name: 'PC', now: T });
      const sess = { id: '33333333-3333-4333-8333-333333333333', userId: user, deviceId: DEV, createdAt: T, lastSeenAt: T };
      await s.createSession(sess);
      await s.saveRefreshToken({ tokenHash: 'abc', sessionId: sess.id, expiresAt: '2026-12-15T09:00:00.000Z', createdAt: T });
      const t = await s.getRefreshToken('abc'); expect(t.sessionId).toBe(sess.id); expect(t.usedAt).toBeNull(); expect(t.expiresAt).toBe('2026-12-15T09:00:00.000Z');
      const results = await Promise.all([s.markRefreshUsed('abc', T), s.markRefreshUsed('abc', T), s.markRefreshUsed('abc', T)]);
      expect(results.filter(Boolean).length).toBe(1);
      expect((await s.getRefreshToken('abc')).usedAt).toBe(T);
      expect(await s.getRefreshToken('missing')).toBeUndefined();
    });
    it('audit log: sequential, hash-chained, keeps nested detail intact even when written concurrently', async () => {
      await Promise.all([1, 2, 3, 4, 5].map((i) => s.appendAudit({ at: `2026-12-01T09:00:0${i}.000Z`, actor_id: user, action: `a${i}`, entity: 'x', entity_id: String(i), detail: { z: i, a: { y: [1, { q: 1, b: 2 }], c: 'ü' } } })));
      const log = await s.listAudit();
      expect(log.length).toBe(5); expect(log.map((e) => e.seq)).toEqual([1, 2, 3, 4, 5]);
      expect(verifyChain(log)).toEqual({ ok: true });
      expect(log[0].detail.a.y[1]).toEqual({ q: 1, b: 2 });
    });
  });
}
module.exports = { storeContract };
