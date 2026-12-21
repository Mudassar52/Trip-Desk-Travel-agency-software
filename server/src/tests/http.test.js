const { loadConfig } = require('../config/env');
const { createMemoryStore } = require('../database/memoryStore');
const { createAuthService } = require('../services/authService');
const { createDispatcher } = require('../http/dispatch');
const { createOwner, seedRoles } = require('../services/bootstrap');
const { hashPassword } = require('../security/password');
const { ROLE_PRESETS } = require('../security/roles');

const FAST = { N: 1024, r: 8, p: 1 };
const GOOD = { NODE_ENV: 'production', DATABASE_URL: 'postgres://u:p@h/db', JWT_SECRET: 'k8Zq1vX9pL3mN7rT5wY2bC4dF6gH0jQ8sA', S3_BUCKET: 'b', S3_ACCESS_KEY_ID: 'id', S3_SECRET_ACCESS_KEY: 'key' };

describe('configuration', () => {
  it('production refuses to start with missing or weak settings and lists every problem at once', () => {
    let msg = ''; try { loadConfig({ NODE_ENV: 'production', JWT_SECRET: 'change-me-change-me-change-me-change-me' }); } catch (e) { msg = e.message; }
    expect(msg).toMatch(/DATABASE_URL is required/); expect(msg).toMatch(/placeholder/);
    expect(() => loadConfig({ ...GOOD, JWT_SECRET: 'short' })).toThrow(/at least 32/);
    expect(() => loadConfig({ ...GOOD, S3_BUCKET: '' })).toThrow(/S3_BUCKET is required/);                      // production must not keep files on Render's temporary disk
    expect(loadConfig(GOOD).s3).toMatchObject({ bucket: 'b' }); expect(loadConfig({ NODE_ENV: 'development' }).s3).toBeNull();
    expect(() => loadConfig({ ...GOOD, PORT: '99999' })).toThrow(/PORT/);
    expect(() => loadConfig({ ...GOOD, MAX_FAILED_LOGINS: '1' })).toThrow(/MAX_FAILED_LOGINS/);
  });
  it('a good production config requires HTTPS by default; development is relaxed', () => {
    const c = loadConfig(GOOD); expect(c.production).toBe(true); expect(c.requireHttps).toBe(true); expect(c.port).toBe(3000);
    expect(loadConfig({ ...GOOD, REQUIRE_HTTPS: 'false' }).requireHttps).toBe(false);
    expect(loadConfig({}).requireHttps).toBe(false);
  });
});

describe('first-run owner', () => {
  it('creates the roles and ONE owner with a chosen password; there is no default account', async () => {
    const store = createMemoryStore();
    expect(await store.getUserByUsername('admin')).toBeUndefined();
    const id = await createOwner(store, { username: 'Owner.Ali', fullName: 'Ali Raza', password: 'Str0ng-Owner-Pass', hashParams: FAST });
    const u = await store.getUserById(id);
    expect(u.passwordHash.startsWith('scrypt$')).toBe(true); expect(u.passwordHash.includes('Str0ng')).toBe(false);
    expect((await store.getAccess(id)).isOwner).toBe(true);
    await expect(createOwner(store, { username: 'second', fullName: 'Two', password: 'Another-Str0ng-Pw', hashParams: FAST })).rejects.toThrow(/already exists/);
  });
  it('can be re-run after a partial failure: roles exist but the owner was never created', async () => {
    const store = createMemoryStore();
    await seedRoles(store);                                                   // first attempt got as far as the roles
    const id = await createOwner(store, { username: 'owner', fullName: 'Ali Raza', password: 'Str0ng-Owner-Pass', hashParams: FAST });
    expect((await store.getAccess(id)).isOwner).toBe(true);
    expect(Object.keys(await seedRoles(store)).length).toBe(0);
  });
  it('refuses weak passwords and bad usernames; seeding twice never duplicates a role', async () => {
    const store = createMemoryStore();
    await expect(createOwner(store, { username: 'owner', fullName: 'A', password: 'password' })).rejects.toThrow(/at least 10/);
    await expect(createOwner(store, { username: 'a b', fullName: 'A', password: 'Str0ng-Owner-Pass' })).rejects.toThrow(/Username/);
    await expect(createOwner(store, { username: 'owner', fullName: ' ', password: 'Str0ng-Owner-Pass' })).rejects.toThrow(/Full name/);
    const first = await seedRoles(store); expect(Object.keys(first).length).toBe(Object.keys(ROLE_PRESETS).length);
    expect(Object.keys(await seedRoles(store)).length).toBe(0);               // second run creates nothing
  });
});

describe('HTTP layer (framework-free dispatcher)', () => {
  let store; let auth; let d; let T; let errors; let ids;
  const dev = { id: '11111111-1111-4111-8111-111111111111', name: 'PC', platform: 'win32' };
  const call = (method, path, { body, token, headers = {}, ip = '9.9.9.9' } = {}) => d.dispatch({ method, path, body, ip, headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers } });
  const login = async (username, password = 'Correct-Pass-1', ip) => (await call('POST', '/api/auth/login', { body: { username, password, device: dev }, ip })).body;
  const config = { requireHttps: false, loginRatePerMinute: 5, jwtSecret: 'j'.repeat(48), hashParams: FAST };

  beforeEach(async () => {
    T = Date.parse('2026-12-01T09:00:00Z'); errors = [];
    store = createMemoryStore();
    auth = createAuthService({ store, now: () => T, config });
    d = createDispatcher({ auth, store, config, now: () => T, onError: (e) => errors.push(e) });
    ids = await seedRoles(store);
    const mk = (u, r, x = {}) => store.createUser({ username: u, fullName: u, roleId: ids[r], passwordHash: hashPassword('Correct-Pass-1', FAST), ...x });
    ids.owner = await mk('owner', 'Owner'); ids.officer = await mk('officer', 'Booking Officer'); ids.new = await mk('newbie', 'Booking Officer', { mustChangePassword: true });
  });

  it('login returns tokens and never caches; bad input is a 400; wrong password is a 401 with no hint', async () => {
    const ok = await call('POST', '/api/auth/login', { body: { username: 'officer', password: 'Correct-Pass-1', device: dev } });
    expect(ok.status).toBe(200); expect(ok.body.accessToken).toBeTruthy(); expect(ok.headers['Cache-Control']).toBe('no-store');
    expect((await call('POST', '/api/auth/login', { body: { username: 'officer' } })).status).toBe(400);
    expect((await call('POST', '/api/auth/login', { body: 'string' })).status).toBe(400);
    expect((await call('POST', '/api/auth/login', { body: { username: 'x'.repeat(500), password: 'a' } })).status).toBe(400);
    const a = await call('POST', '/api/auth/login', { body: { username: 'officer', password: 'nope' }, ip: '7.7.7.1' });
    const b = await call('POST', '/api/auth/login', { body: { username: 'ghost', password: 'nope' }, ip: '7.7.7.2' });
    expect(a.status).toBe(401); expect(a.body).toEqual(b.body);
  });

  it('login attempts are rate limited per client address, with Retry-After; another address is unaffected; the window resets', async () => {
    for (let i = 0; i < 5; i++) await call('POST', '/api/auth/login', { body: { username: 'ghost', password: 'x' }, ip: '1.2.3.4' });
    const blocked = await call('POST', '/api/auth/login', { body: { username: 'officer', password: 'Correct-Pass-1' }, ip: '1.2.3.4' });
    expect(blocked.status).toBe(429); expect(blocked.headers['Retry-After']).toBe('60'); expect(blocked.body.error.code).toBe('RATE_LIMITED');
    expect((await call('POST', '/api/auth/login', { body: { username: 'officer', password: 'Correct-Pass-1' }, ip: '5.6.7.8' })).status).toBe(200);
    T += 61000;
    expect((await call('POST', '/api/auth/login', { body: { username: 'officer', password: 'Correct-Pass-1' }, ip: '1.2.3.4' })).status).toBe(200);
  });

  it('protected routes need a valid bearer token', async () => {
    expect((await call('GET', '/api/auth/me')).status).toBe(401);
    expect((await call('GET', '/api/auth/me', { headers: { authorization: 'Basic abc' } })).status).toBe(401);
    expect((await call('GET', '/api/auth/me', { token: 'garbage' })).status).toBe(401);
    const r = await login('officer');
    const me = await call('GET', '/api/auth/me', { token: r.accessToken });
    expect(me.status).toBe(200); expect(me.body.user.username).toBe('officer');
    expect(JSON.stringify(me.body)).not.toMatch(/passwordHash|password_hash|scrypt|\$2[aby]\$|refresh/i);   // no secret material in /me
  });

  it('permissions are enforced on the server: an officer cannot list devices or revoke one or reset passwords; the owner can', async () => {
    const o = await login('officer'); const w = await login('owner');
    expect((await call('GET', '/api/devices', { token: o.accessToken })).status).toBe(403);
    expect((await call('POST', `/api/devices/${dev.id}/revoke`, { token: o.accessToken })).status).toBe(403);
    expect((await call('POST', `/api/users/${ids.owner}/reset-password`, { token: o.accessToken, body: { temporaryPassword: 'Temp-Pass-12345' } })).status).toBe(403);
    expect((await call('GET', '/api/devices', { token: w.accessToken })).body.devices.length).toBe(1);
    expect((await call('POST', `/api/users/${ids.officer}/active`, { token: w.accessToken, body: { active: 'yes' } })).status).toBe(400);
    expect((await call('POST', '/api/devices/not-a-uuid/revoke', { token: w.accessToken })).status).toBe(400);
    expect((await call('POST', `/api/devices/${dev.id}/revoke`, { token: w.accessToken })).status).toBe(200);
    expect((await call('GET', '/api/auth/me', { token: o.accessToken })).status).toBe(401);     // the officer's device was just revoked
  });

  it('a person who must change the password can do nothing else until they do', async () => {
    const n = await login('newbie');
    expect(n.user.mustChangePassword).toBe(true);
    const blocked = await call('GET', '/api/devices', { token: n.accessToken });
    expect(blocked.status).toBe(403); expect(blocked.body.error.code).toBe('PASSWORD_CHANGE_REQUIRED');
    // reading ONE'S OWN account stays possible (the desktop revalidates with it); it says the change is still due
    const me = await call('GET', '/api/auth/me', { token: n.accessToken });
    expect(me.status).toBe(200); expect(me.body.user.mustChangePassword).toBe(true);
    expect((await call('POST', '/api/auth/change-password', { token: n.accessToken, body: { oldPassword: 'Correct-Pass-1', newPassword: 'weak' } })).status).toBe(400);
    expect((await call('POST', '/api/auth/change-password', { token: n.accessToken, body: { oldPassword: 'Correct-Pass-1', newPassword: 'My-Own-Pass-2026' } })).status).toBe(200);
    const again = await login('newbie', 'My-Own-Pass-2026');
    expect((await call('GET', '/api/auth/me', { token: again.accessToken })).status).toBe(200);
  });

  it('refresh and logout work through HTTP; a replayed refresh token ends the session', async () => {
    const r = await login('officer');
    const r2 = await call('POST', '/api/auth/refresh', { body: { refreshToken: r.refreshToken, deviceId: dev.id } });
    expect(r2.status).toBe(200);
    expect((await call('POST', '/api/auth/refresh', { body: { refreshToken: r.refreshToken, deviceId: dev.id } })).status).toBe(401);
    expect((await call('GET', '/api/auth/me', { token: r2.body.accessToken })).status).toBe(401);
    const r3 = await login('officer');
    expect((await call('POST', '/api/auth/logout', { body: { refreshToken: r3.refreshToken } })).status).toBe(200);
    expect((await call('GET', '/api/auth/me', { token: r3.accessToken })).status).toBe(401);
  });

  it('production mode refuses plain HTTP (except the health check); unknown routes and methods are 404', async () => {
    const prod = createDispatcher({ auth, store, config: { ...config, requireHttps: true }, now: () => T });
    const req = (method, path, headers = {}) => prod.dispatch({ method, path, ip: '1.1.1.1', headers, body: { username: 'officer', password: 'Correct-Pass-1' } });
    expect((await req('POST', '/api/auth/login')).status).toBe(426);
    expect((await req('POST', '/api/auth/login', { 'X-Forwarded-Proto': 'https' })).status).toBe(200);
    expect((await req('GET', '/api/health')).status).toBe(200);
    expect((await call('GET', '/api/nothing')).status).toBe(404);
    expect((await call('DELETE', '/api/auth/me')).status).toBe(404);
  });

  it('an unexpected fault returns a generic 500 and logs the detail on the server only', async () => {
    const broken = { ...store, getUserByUsername: async () => { throw new Error('connection to db-internal-host:5432 refused'); } };
    const a2 = createAuthService({ store: broken, now: () => T, config });
    const d2 = createDispatcher({ auth: a2, store: broken, config, now: () => T, onError: (e) => errors.push(e) });
    const r = await d2.dispatch({ method: 'POST', path: '/api/auth/login', ip: '1.1.1.1', headers: {}, body: { username: 'officer', password: 'x' } });
    expect(r.status).toBe(500); expect(JSON.stringify(r.body)).not.toMatch(/db-internal-host|5432/);
    expect(errors.length).toBe(1); expect(errors[0].message).toMatch(/db-internal-host/);
  });
});
