const { createMemoryStore } = require('../database/memoryStore');
const { createAuthService } = require('../services/authService');
const { createDispatcher } = require('../http/dispatch');

const FAST = { N: 1024, r: 8, p: 1 };
function make(extra = {}) {
  const store = createMemoryStore();
  const config = { requireHttps: false, loginRatePerMinute: 1000, hashParams: FAST, jwtSecret: 'x'.repeat(40), ...extra };
  const auth = createAuthService({ store, now: () => Date.now(), legacyVerify: async () => false, config: { jwtSecret: config.jwtSecret, hashParams: FAST } });
  const d = createDispatcher({ auth, store, config });
  const call = (method, path, body) => d.dispatch({ method, path, body, ip: '1.1.1.1', headers: {} });
  return { call, store };
}
const OWNER = { username: 'client', fullName: 'Client Owner', password: 'Strong-Pass-77', setupKey: 'SETUP-1234' };

it('status says no owner yet, then registers once, then never again', async () => {
  const { call } = make({ setupKey: 'SETUP-1234', production: true });
  let r = await call('GET', '/api/setup/status');
  expect(r.body).toEqual({ ownerExists: false, setupKeyRequired: true });
  r = await call('POST', '/api/setup/owner', OWNER);
  expect(r.status).toBe(201);
  r = await call('GET', '/api/setup/status');
  expect(r.body.ownerExists).toBe(true);
  r = await call('POST', '/api/setup/owner', { ...OWNER, username: 'second' });
  expect(r.status).toBe(409); expect(r.body.error.code).toBe('OWNER_EXISTS');
  const login = await call('POST', '/api/auth/login', { username: 'client', password: 'Strong-Pass-77', device: { id: 'd1', name: 'PC', platform: 'win32' } });
  expect(login.status).toBe(200);
  expect(login.body.user.isOwner).toBe(true);
});

it('wrong or missing setup code is refused and creates nothing', async () => {
  const { call } = make({ setupKey: 'SETUP-1234', production: true });
  let r = await call('POST', '/api/setup/owner', { ...OWNER, setupKey: 'nope-nope' });
  expect(r.status).toBe(403); expect(r.body.error.code).toBe('BAD_SETUP_KEY');
  r = await call('POST', '/api/setup/owner', { ...OWNER, setupKey: '' });
  expect(r.status).toBe(403);
  expect((await call('GET', '/api/setup/status')).body.ownerExists).toBe(false);
});

it('production server without SETUP_KEY refuses to register anybody', async () => {
  const { call } = make({ production: true });
  const r = await call('POST', '/api/setup/owner', OWNER);
  expect(r.status).toBe(403); expect(r.body.error.code).toBe('SETUP_KEY_MISSING');
});

it('weak password is refused with a readable message', async () => {
  const { call } = make({ setupKey: 'SETUP-1234' });
  const r = await call('POST', '/api/setup/owner', { ...OWNER, password: 'short' });
  expect(r.status).toBe(400);
  expect(r.body.error.message.length > 5).toBeTruthy();
});

it('two registrations at the same moment create exactly one Owner', async () => {
  const { call, store } = make({ setupKey: 'SETUP-1234' });
  const [a, b] = await Promise.all([call('POST', '/api/setup/owner', OWNER), call('POST', '/api/setup/owner', { ...OWNER, username: 'other' })]);
  expect([a.status, b.status].sort()).toEqual([201, 409]);
  const role = await store.findRoleByName('Owner');
  expect(await store.countUsersWithRole(role.id)).toBe(1);
});
