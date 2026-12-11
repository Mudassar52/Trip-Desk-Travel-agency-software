/* Checks a RUNNING server end to end (Node 18+ global fetch):  BASE_URL=https://your-service.onrender.com SMOKE_USER=... SMOKE_PASSWORD=... npm run smoke
 * Health, a wrong login must fail, a right login must work, /me must answer, refresh must rotate, logout must end the session. */
const base = (process.env.BASE_URL || 'http://localhost:3000').replace(/\/$/, '');
const j = async (method, p, body, token) => { const r = await fetch(base + p, { method, headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined }); let b = null; try { b = await r.json(); } catch (_) { /* no body */ } return { status: r.status, body: b }; };
const check = (name, ok) => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}`); if (!ok) process.exitCode = 1; };
(async () => {
  const device = { id: '00000000-0000-4000-8000-000000000001', name: 'smoke test', platform: 'script' };
  check('health', (await j('GET', '/api/health')).status === 200);
  check('wrong password is refused', (await j('POST', '/api/auth/login', { username: process.env.SMOKE_USER || 'x', password: 'definitely-wrong-password-1', device })).status === 401);
  if (!process.env.SMOKE_USER || !process.env.SMOKE_PASSWORD) return console.log('Set SMOKE_USER and SMOKE_PASSWORD to test a real login.');
  const l = await j('POST', '/api/auth/login', { username: process.env.SMOKE_USER, password: process.env.SMOKE_PASSWORD, device });
  check('login', l.status === 200 && !!l.body.accessToken); if (l.status !== 200) return;
  check('/me with token', (await j('GET', '/api/auth/me', null, l.body.accessToken)).status === 200);
  check('/me without token is refused', (await j('GET', '/api/auth/me')).status === 401);
  const r = await j('POST', '/api/auth/refresh', { refreshToken: l.body.refreshToken, deviceId: l.body.deviceId });
  check('refresh', r.status === 200 && r.body.refreshToken !== l.body.refreshToken);
  check('logout', (await j('POST', '/api/auth/logout', { refreshToken: r.body.refreshToken })).status === 200);
  check('session is dead after logout', (await j('GET', '/api/auth/me', null, r.body.accessToken)).status === 401);
})();
