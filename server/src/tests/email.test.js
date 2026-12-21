const fs = require('fs'); const os = require('os'); const path = require('path'); const crypto = require('crypto');
const { createMemoryStore } = require('../database/memoryStore'); const { createMemoryEmailStore } = require('../email/memoryEmailStore'); const { createMemoryDocumentStore } = require('../documents/memoryDocumentStore');
const { createFileStorage } = require('../documents/fileStorage'); const { createDocumentService } = require('../documents/documentService'); const { createEmailService } = require('../email/emailService');
const { createProviders } = require('../email/providers'); const { createSecretBox } = require('../email/secretBox'); const { createAuthService } = require('../services/authService'); const { createDispatcher } = require('../http/dispatch');
const { seedRoles } = require('../services/bootstrap'); const { hashPassword } = require('../security/password');

const FAST = { N: 1024, r: 8, p: 1 };
const dev = (n) => `${String(n).repeat(8)}-${String(n).repeat(4)}-4${String(n).repeat(3)}-8${String(n).repeat(3)}-${String(n).repeat(12)}`;
const uid = () => crypto.randomUUID(); const pdf = (l) => Buffer.from(`%PDF-1.7\n% ${l}\n%%EOF`);
const resp = (status, body) => ({ ok: status >= 200 && status < 300, status, text: async () => (body === undefined ? '' : JSON.stringify(body)) });

/** A fake Google + Microsoft: real PKCE check, one-time codes, access tokens that expire, scopes, revocation, and switches to make things fail. */
function fakeCloud(clock) {
  const st = { codes: new Map(), refresh: new Map(), access: new Map(), revoked: new Set(), sent: [], graph: [], inbox: [], calls: [], fail: {}, n: 0 };
  const issue = (rt, ttl = 3600) => { const t = `at-${++st.n}`; st.access.set(t, { rt, exp: clock() + ttl * 1000 }); return t; };
  st.consent = (authUrl, { email, deny, omitScopes = [], noRefresh } = {}) => {
    const u = new URL(authUrl); const code = `code-${++st.n}`; const requested = u.searchParams.get('scope').split(' ').filter((x) => !omitScopes.includes(x));
    st.codes.set(code, { email, scopes: requested, challenge: u.searchParams.get('code_challenge'), redirect: u.searchParams.get('redirect_uri'), client: u.searchParams.get('client_id'), noRefresh }); return { code, state: u.searchParams.get('state'), params: Object.fromEntries(u.searchParams) };
  };
  const bearer = (o) => { const t = String((o.headers || {}).Authorization || '').replace('Bearer ', ''); const a = st.access.get(t); return a && a.exp > clock() && !st.revoked.has(a.rt) ? { ...a, token: t } : null; };
  st.fetch = async (url, o = {}) => {
    st.calls.push([o.method || 'GET', url]); const u = new URL(url); const q = o.body && typeof o.body === 'string' && !o.body.startsWith('{') ? new URLSearchParams(o.body) : null;
    if (st.fail.network && /gmail|graph/.test(u.host)) { if (st.fail.network === 'once') st.fail.network = null; throw new Error('ECONNRESET'); }
    if (u.pathname.endsWith('/token')) {
      if (q.get('grant_type') === 'authorization_code') { const c = st.codes.get(q.get('code')); if (!c || q.get('client_secret') !== 'sec') return resp(400, { error: 'invalid_grant' }); st.codes.delete(q.get('code'));
        if (crypto.createHash('sha256').update(q.get('code_verifier')).digest('base64url') !== c.challenge) return resp(400, { error: 'invalid_grant' }); const rt = c.noRefresh ? undefined : `rt-${++st.n}`; if (rt) st.refresh.set(rt, { email: c.email, scopes: c.scopes });
        return resp(200, { access_token: issue(rt || 'x'), refresh_token: rt, expires_in: 3600, scope: c.scopes.join(' ') }); }
      const r = st.refresh.get(q.get('refresh_token')); if (!r || st.revoked.has(q.get('refresh_token')) || st.fail.invalidGrant) return resp(400, { error: 'invalid_grant' }); return resp(200, { access_token: issue(q.get('refresh_token')), expires_in: 3600 });
    }
    if (u.pathname === '/oauth2/revoke' || u.pathname === '/revoke') { st.revoked.add(q.get('token')); return resp(200, {}); }
    if (u.pathname === '/v1/userinfo') { const a = bearer(o); return a ? resp(200, { email: st.refresh.get(a.rt) ? st.refresh.get(a.rt).email : 'x', email_verified: true }) : resp(401, {}); }
    if (u.pathname === '/v1.0/me') { const a = bearer(o); return a ? resp(200, { mail: st.refresh.get(a.rt).email }) : resp(401, {}); }
    const a = bearer(o); if (st.fail.expire401 && a) { st.fail.expire401 = false; st.access.delete(a.token); return resp(401, { error: { status: 'UNAUTHENTICATED' } }); } if (!a) return resp(401, { error: { status: 'UNAUTHENTICATED' } });
    const granted = st.refresh.get(a.rt).scopes;
    if (u.pathname.endsWith('/messages/send')) {
      if (!granted.some((x) => x.endsWith('gmail.send'))) return resp(403, { error: { status: 'PERMISSION_DENIED' } }); if (st.fail.status) return resp(st.fail.status, { error: { status: st.fail.status === 429 ? 'RESOURCE_EXHAUSTED' : 'UNAVAILABLE' } });
      const raw = Buffer.from(JSON.parse(o.body).raw, 'base64url').toString(); st.sent.push(raw); return resp(200, { id: `gm-${st.sent.length}` });
    }
    if (u.pathname === '/v1.0/me/sendMail') { if (st.fail.status) return resp(st.fail.status, { error: { code: 'ApplicationThrottled' } }); st.graph.push(JSON.parse(o.body)); return resp(202); }
    if (u.pathname.endsWith('/messages') && (o.method || 'GET') === 'GET') { if (!granted.some((x) => x.endsWith('gmail.readonly'))) return resp(403, { error: { status: 'PERMISSION_DENIED', errors: [{ reason: 'insufficientPermissions' }] } }); return resp(200, { messages: st.inbox.map((m) => ({ id: m.id })) }); }
    const mm = /\/messages\/([^/?]+)$/.exec(u.pathname); if (mm) { if (!granted.some((x) => x.endsWith('gmail.readonly'))) return resp(403, { error: { status: 'PERMISSION_DENIED' } }); return resp(200, st.inbox.find((m) => m.id === mm[1])); }
    return resp(404, {});
  };
  return st;
}

describe('central email (Gmail API, Outlook Graph, SMTP adapter) against a fake provider', () => {
  let T; let store; let estore; let cloud; let box; let auth; let d; let tok; let who; let svc; let docs; let dstore; let root; let smtpCalls; let providers; let smtpOn;
  const call = (t, method, p, body, query) => d.dispatch({ method, path: p, body, query, headers: { authorization: t ? `Bearer ${t}` : undefined, 'x-forwarded-proto': 'https' }, ip: '1.1.1.1' });
  const login = async (u, n) => (await auth.login({ username: u, password: 'Correct-Pass-1', device: { id: dev(n) } })).accessToken;
  const callback = (q) => d.dispatch({ method: 'GET', path: '/api/email/oauth/callback', query: q, headers: { 'x-forwarded-proto': 'https' }, ip: '9.9.9.9' });
  async function connect(who2 = 'owner', { email = 'office@agency.com', provider = 'gmail', inbox = false, accountId, ...o } = {}) {
    const s = await call(tok[who2], 'POST', '/api/email/oauth/start', { provider, enableInbox: inbox, accountId }); if (s.status !== 200) return { start: s };
    const c = cloud.consent(s.body.authUrl, { email, ...o }); const cb = await callback({ code: c.code, state: c.state }); return { start: s, cb, c };
  }
  const mail = (o = {}) => ({ clientEmailId: uid(), to: ['ali@example.com'], subject: 'Booking BK-1025 confirmed', bodyHtml: '<p>Dear Ali</p>', bodyText: 'Dear Ali', ...o });
  const send = (t, o) => call(t, 'POST', '/api/email/send', mail(o));
  const accounts = async () => (await call(tok.owner, 'GET', '/api/email/overview')).body.accounts;

  beforeEach(async () => {
    T = Date.parse('2026-12-04T09:00:00Z'); const clock = () => T; cloud = fakeCloud(clock); smtpCalls = []; smtpOn = false; root = fs.mkdtempSync(path.join(os.tmpdir(), 'em-'));
    store = createMemoryStore(); estore = createMemoryEmailStore({ now: clock }); dstore = createMemoryDocumentStore(); box = createSecretBox(crypto.randomBytes(32).toString('base64'));
    auth = createAuthService({ store, now: clock, config: { jwtSecret: 'mail'.repeat(10), hashParams: FAST } });
    docs = createDocumentService({ store: dstore, storage: createFileStorage(root), users: store, auth, now: clock });
    providers = createProviders({ fetch: cloud.fetch, now: clock, google: { clientId: 'gid', clientSecret: 'sec', redirectUri: 'https://api.example.com/api/email/oauth/callback' }, microsoft: { clientId: 'mid', clientSecret: 'sec', redirectUri: 'https://api.example.com/api/email/oauth/callback' }, smtpSend: async (smtp, raw, env) => { if (!smtpOn) throw new Error('off'); smtpCalls.push({ smtp, raw: raw.toString(), env }); } });
    svc = createEmailService({ store: estore, providers, box, users: store, auth, documents: docs, now: clock });
    d = createDispatcher({ auth, store, config: { requireHttps: true }, email: svc, documents: docs, now: clock });
    const roles = await seedRoles(store); const mk = (u, r) => store.createUser({ username: u, fullName: u, roleId: roles[r], passwordHash: hashPassword('Correct-Pass-1', FAST) });
    await mk('owner', 'Owner'); await mk('officer', 'Booking Officer'); await mk('acct', 'Accountant'); await mk('mgr', 'Manager');
    tok = {}; who = {}; let n = 1; for (const u of ['owner', 'officer', 'acct', 'mgr']) { tok[u] = await login(u, n++); who[u] = (await auth.authenticate(tok[u])).userId; }
  });

  it('Gmail connect: only gmail.send is requested, PKCE + state + offline access; the refresh token is stored encrypted and never shown', async () => {
    const r = await connect(); expect(r.cb.status).toBe(200); expect(r.cb.html).toContain('office@agency.com is connected');
    expect(r.c.params).toMatchObject({ code_challenge_method: 'S256', access_type: 'offline', response_type: 'code', client_id: 'gid', redirect_uri: 'https://api.example.com/api/email/oauth/callback' });
    expect(r.c.params.scope).toContain('gmail.send'); expect(r.c.params.scope).not.toContain('readonly'); expect(r.c.params.client_secret).toBeUndefined(); expect(r.c.params.state.length).toBeGreaterThan(30);
    const raw = await estore.listAccounts(); expect(raw[0].refreshTokenEnc).toMatch(/^v1\./); expect(raw[0].refreshTokenEnc).not.toContain('rt-'); expect(box.decrypt(raw[0].refreshTokenEnc)).toMatch(/^rt-/);
    const ov = await call(tok.owner, 'GET', '/api/email/overview'); expect(ov.body.accounts[0]).toMatchObject({ provider: 'gmail', email: 'office@agency.com', status: 'connected', inboxEnabled: false, isDefault: true }); expect(JSON.stringify(ov.body)).not.toMatch(/rt-|refresh|v1\.|secret/i);
    expect((await store.listAudit()).map((a) => a.action)).toContain('email.connected'); expect(ov.body.configured).toEqual({ gmail: true, outlook: true, smtp: true });
  });

  it('CSRF and replay protection: a wrong, reused, expired or missing state connects nothing', async () => {
    const s = await call(tok.owner, 'POST', '/api/email/oauth/start', { provider: 'gmail' }); const c = cloud.consent(s.body.authUrl, { email: 'office@agency.com' });
    for (const q of [{ code: c.code, state: 'forged-state' }, { code: c.code }, {}, { state: c.state }, { state: c.state, code: '' }]) { const r = await callback(q); expect(r.status).toBe(400); } expect(await accounts()).toEqual([]);
    const ok = await callback({ code: c.code, state: c.state }); expect(ok.status).toBe(200); const replay = await callback({ code: c.code, state: c.state }); expect(replay.status).toBe(400); expect(replay.html).toContain('not valid');
    const s2 = await call(tok.owner, 'POST', '/api/email/oauth/start', { provider: 'gmail' }); const c2 = cloud.consent(s2.body.authUrl, { email: 'other@agency.com' }); T += 11 * 60000; const late = await callback({ code: c2.code, state: c2.state }); expect(late.status).toBe(400); expect((await accounts()).map((a) => a.email)).toEqual(['office@agency.com']);
  });

  it('a stolen authorisation code cannot be used without the matching PKCE verifier; a cancelled sign-in is handled', async () => {
    const s = await call(tok.owner, 'POST', '/api/email/oauth/start', { provider: 'gmail' }); const c = cloud.consent(s.body.authUrl, { email: 'office@agency.com' }); cloud.codes.get(c.code).challenge = 'someone-elses-challenge';
    const r = await callback({ code: c.code, state: c.state }); expect(r.status).toBe(400); expect(await accounts()).toEqual([]);
    const s2 = await call(tok.owner, 'POST', '/api/email/oauth/start', { provider: 'gmail' }); const u = new URL(s2.body.authUrl); const denied = await callback({ error: 'access_denied', state: u.searchParams.get('state') }); expect(denied.status).toBe(400); expect(denied.html).toContain('cancelled');
  });

  it('what is refused: no send permission granted, no refresh token, a different account than expected, HTML in messages is escaped', async () => {
    const a = await connect('owner', { omitScopes: ['https://www.googleapis.com/auth/gmail.send'] }); expect(a.cb.status).toBe(400); expect(a.cb.html).toContain('permission to send');
    const b = await connect('owner', { noRefresh: true }); expect(b.cb.status).toBe(400); expect(await accounts()).toEqual([]);
    await connect(); const id = (await accounts())[0].id; const wrong = await connect('owner', { email: 'someone.else@gmail.com', accountId: id }); expect(wrong.cb.status).toBe(400); expect(wrong.cb.html).toContain('office@agency.com'); expect(wrong.cb.html).not.toContain('<script');
  });

  it('only the Owner / administrator can manage accounts; sending and history need the email permission', async () => {
    for (const u of ['officer', 'mgr', 'acct']) { expect((await call(tok[u], 'POST', '/api/email/oauth/start', { provider: 'gmail' })).status).toBe(403); }
    await connect(); const id = (await accounts())[0].id;
    for (const u of ['officer', 'mgr']) { expect((await call(tok[u], 'POST', '/api/email/accounts/disconnect', { id })).status).toBe(403); expect((await call(tok[u], 'POST', '/api/email/accounts/default', { id })).status).toBe(403); }
    expect((await send(tok.officer)).status).toBe(200); expect((await send(tok.acct)).status).toBe(403); expect((await call(tok.acct, 'GET', '/api/email/overview')).status).toBe(403); expect((await call(tok.acct, 'POST', '/api/email/messages/list', {})).status).toBe(403);
    expect((await call(tok.officer, 'POST', '/api/email/inbox/sync', { accountId: id })).status).toBe(403);
  });

  it('sends through the Gmail API: Sent, provider id, a real MIME message; the same request again sends nothing more', async () => {
    await connect(); const body = mail({ subject: 'عمرہ تصدیق ✈️', relatedBooking: 'BK-1025', relatedCustomer: 'C-7', category: 'Booking', cc: ['boss@agency.com'] }); const a = await call(tok.officer, 'POST', '/api/email/send', body);
    expect(a.status).toBe(200); expect(a.body.message).toMatchObject({ status: 'Sent', from: 'office@agency.com', to: ['ali@example.com'], cc: ['boss@agency.com'], relatedBooking: 'BK-1025', retryCount: 0 }); expect(cloud.sent).toHaveLength(1);
    expect(cloud.sent[0]).toContain('To: ali@example.com'); expect(cloud.sent[0]).toContain('Cc: boss@agency.com'); expect(cloud.sent[0]).toMatch(/Subject: =\?UTF-8\?B\?/); expect(cloud.sent[0]).toContain('multipart/alternative');
    const again = await call(tok.officer, 'POST', '/api/email/send', body); expect(again.body.duplicate).toBe(true); expect(again.body.message.id).toBe(a.body.message.id); expect(cloud.sent).toHaveLength(1);
    const g = await call(tok.officer, 'POST', '/api/email/messages/get', { id: a.body.message.id }); expect(g.body.logs.map((l) => l.event)).toEqual(['queued', 'attempt', 'sent']); expect(g.body.message.bodyHtml).toBe('<p>Dear Ali</p>');
  });

  it('attachments come from documents the sender may read, with their real bytes', async () => {
    await connect(); const buf = pdf('invoice'); const up = await call(tok.owner, 'POST', '/api/documents/upload', { clientDocId: uid(), name: 'Invoice 12.pdf', module: 'reports', recordRef: 'REP-12', contentBase64: buf.toString('base64') });
    expect(up.status).toBe(200); const r = await send(tok.owner, { attachmentIds: [up.body.document.id] }); expect(r.body.message.status).toBe('Sent'); expect(r.body.message.attachments).toEqual([{ id: up.body.document.id, name: 'Invoice 12.pdf', size: buf.length }]);
    expect(cloud.sent[0]).toContain('filename="Invoice 12.pdf"'); const b64 = cloud.sent[0].split('Content-Transfer-Encoding: base64\r\n\r\n').pop().split('\r\n--')[0].replace(/\r\n/g, ''); expect(Buffer.from(b64, 'base64').equals(buf)).toBe(true);
    expect((await send(tok.officer, { attachmentIds: [up.body.document.id] })).status).toBe(403);                       // Booking Officer cannot read reports, so cannot attach them
    expect((await send(tok.owner, { attachmentIds: [uid()] })).status).toBe(404); expect((await send(tok.owner, { attachmentIds: Array(6).fill(up.body.document.id) })).status).toBe(400);
  });

  it('input is checked and header injection is refused; nothing is sent', async () => {
    await connect();
    for (const bad of [{ to: [] }, { to: ['not-an-email'] }, { to: ['a@b.com\r\nBcc: spy@evil.com'] }, { subject: 'Hi\r\nBcc: spy@evil.com' }, { subject: '' }, { bodyHtml: '', bodyText: '' }, { clientEmailId: 'x' }, { to: Array(51).fill('a@b.com') }, { cc: 'x@y.com' }]) expect((await send(tok.owner, bad)).status).toBe(400);
    expect(cloud.sent).toHaveLength(0); expect((await call(tok.owner, 'POST', '/api/email/messages/list', {})).body.messages).toEqual([]);
  });

  it('an expired access token is refreshed quietly; a 401 in the middle is refreshed once and the mail is still sent exactly once', async () => {
    await connect(); await send(tok.owner); const refreshes = () => cloud.calls.filter((c) => c[1].endsWith('/token') && c[0] === 'POST').length; const before = refreshes();
    T += 2 * 3600e3; tok.owner = await login('owner', 1); expect((await send(tok.owner)).body.message.status).toBe('Sent'); expect(refreshes()).toBe(before + 1);
    cloud.fail.expire401 = true; const r = await send(tok.owner); expect(r.body.message.status).toBe('Sent'); expect(cloud.sent).toHaveLength(3); expect(r.body.message.retryCount).toBe(0);
  });

  it('a revoked / expired sign-in: Failed, account needs reconnecting, no automatic retry; reconnecting fixes it and a manual retry sends', async () => {
    await connect(); const id = (await accounts())[0].id; cloud.fail.invalidGrant = true; T += 2 * 3600e3; tok.owner = await login('owner', 1);
    const r = await send(tok.owner); expect(r.body.message).toMatchObject({ status: 'Failed', errorCode: 'AUTH', nextRetryAt: null }); expect((await accounts())[0]).toMatchObject({ status: 'needs_reauth' }); expect((await accounts())[0].lastError).toMatch(/revoked|expired/);
    expect((await svc.processQueue())).toEqual({ retried: 0, settled: 0 }); const blocked = await send(tok.owner); expect(blocked.status).toBe(400); expect(blocked.body.error.code).toBe('NO_ACCOUNT'); expect(blocked.body.error.message).toContain('connected again');
    cloud.fail.invalidGrant = false; const re = await connect('owner', { accountId: id }); expect(re.cb.status).toBe(200); expect((await accounts())[0]).toMatchObject({ status: 'connected', lastError: null });
    const again = await call(tok.owner, 'POST', '/api/email/retry', { id: r.body.message.id }); expect(again.body.message).toMatchObject({ status: 'Sent', retryCount: 1 }); expect(cloud.sent).toHaveLength(1);
  });

  it('rate limits and outages: automatic retry with growing waits, stops after 3, then manual retry works; nothing is sent twice', async () => {
    await connect(); cloud.fail.status = 429; const r = (await send(tok.owner)).body.message; expect(r).toMatchObject({ status: 'Failed', errorCode: 'RATE_LIMIT', retryCount: 1 }); expect(Date.parse(r.nextRetryAt) - T).toBe(60000);
    expect(await svc.processQueue()).toEqual({ retried: 0, settled: 0 }); T += 61000; expect((await svc.processQueue()).retried).toBe(1); let m = (await estore.getMessage(r.id)); expect(m.retryCount).toBe(2); expect(Date.parse(m.nextRetryAt) - T).toBe(300000);
    T += 301000; await svc.processQueue(); m = await estore.getMessage(r.id); expect(m.retryCount).toBe(3); expect(Date.parse(m.nextRetryAt) - T).toBe(900000); T += 901000; await svc.processQueue(); m = await estore.getMessage(r.id); expect(m).toMatchObject({ status: 'Failed', retryCount: 4, nextRetryAt: null });
    cloud.fail.status = 0; T += 3600e3; expect((await svc.processQueue()).retried).toBe(0); expect(cloud.sent).toHaveLength(0);
    tok.owner = await login('owner', 1); expect((await call(tok.owner, 'POST', '/api/email/retry', { id: r.id })).body.message.status).toBe('Sent'); expect(cloud.sent).toHaveLength(1);
    cloud.fail.status = 503; const down = (await send(tok.owner)).body.message; expect(down.errorCode).toBe('UNAVAILABLE'); expect(down.nextRetryAt).not.toBeNull();
  });

  it('connection lost DURING the send: "Delivery Unknown", never retried automatically or by a click; only an explicit Resend creates a new, linked email', async () => {
    await connect(); cloud.fail.network = 'once'; const r = (await send(tok.owner)).body.message; expect(r).toMatchObject({ status: 'Delivery Unknown', errorCode: 'SENDING_INTERRUPTED', nextRetryAt: null });
    T += 3600e3; expect(await svc.processQueue()).toEqual({ retried: 0, settled: 0 }); tok.owner = await login('owner', 1); const rt = await call(tok.owner, 'POST', '/api/email/retry', { id: r.id }); expect(rt.status).toBe(400); expect(rt.body.error.message).toContain('may already have been delivered'); expect(cloud.sent).toHaveLength(0);
    const rs = await call(tok.owner, 'POST', '/api/email/resend', { id: r.id, clientEmailId: uid() }); expect(rs.body.message).toMatchObject({ status: 'Sent', resendOf: r.id }); expect(cloud.sent).toHaveLength(1); expect((await estore.getMessage(r.id)).status).toBe('Delivery Unknown');
  });

  it('two clicks / two workers at once: exactly one send', async () => {
    await connect(); cloud.fail.status = 429; const r = (await send(tok.owner)).body.message; cloud.fail.status = 0; tok.owner = await login('owner', 1);
    const [a, b] = await Promise.all([call(tok.owner, 'POST', '/api/email/retry', { id: r.id }), call(tok.owner, 'POST', '/api/email/retry', { id: r.id })]);
    expect([a.status, b.status].sort()).toEqual([200, 409]); expect(cloud.sent).toHaveLength(1);
  });

  it('a send interrupted by a server restart (stuck in Sending) is settled as Delivery Unknown, never sent again', async () => {
    await connect(); const acc = (await estore.listAccounts())[0]; await estore.insertMessage({ id: uid(), accountId: acc.id, fromEmail: acc.email, to: ['a@b.com'], subject: 's', bodyText: 'x', status: 'Queued', clientEmailId: uid(), createdBy: who.owner }); const m = (await estore.listMessages({})).messages[0]; await estore.claim(m.id, ['Queued']);
    expect(await svc.processQueue()).toEqual({ retried: 0, settled: 0 }); T += 11 * 60000; expect(await svc.processQueue()).toEqual({ retried: 0, settled: 1 }); expect((await estore.getMessage(m.id)).status).toBe('Delivery Unknown'); expect(cloud.sent).toHaveLength(0); expect(await svc.processQueue()).toEqual({ retried: 0, settled: 0 });
  });

  it('disconnect: token revoked at Google, forgotten here, sending stops; others cannot see or use it', async () => {
    await connect(); const acc = (await estore.listAccounts())[0]; const rt = box.decrypt(acc.refreshTokenEnc); const r = await call(tok.owner, 'POST', '/api/email/accounts/disconnect', { id: acc.id }); expect(r.body).toEqual({ ok: true, revoked: true }); expect(cloud.revoked.has(rt)).toBe(true);
    expect((await estore.getAccount(acc.id))).toMatchObject({ status: 'disconnected', refreshTokenEnc: null }); expect(await accounts()).toEqual([]); expect((await send(tok.owner)).body.error.code).toBe('NO_ACCOUNT'); expect((await call(tok.owner, 'POST', '/api/email/accounts/disconnect', { id: acc.id })).status).toBe(404);
    expect((await connect()).cb.status).toBe(200); expect(await accounts()).toHaveLength(1);
  });

  it('inbox reading is a separate, later permission; sync stores each message once; a missing permission switches it off', async () => {
    await connect(); const id = (await accounts())[0].id; const b64 = (s) => Buffer.from(s).toString('base64url');
    cloud.inbox = [{ id: 'g1', threadId: 't', snippet: 'Hi', internalDate: '1764806400000', labelIds: ['INBOX', 'UNREAD'], payload: { headers: [{ name: 'From', value: 'Ali <ali@example.com>' }, { name: 'Subject', value: 'Date change' }], mimeType: 'text/plain', body: { data: b64('Please change my date') } } }];
    expect((await call(tok.owner, 'POST', '/api/email/inbox/sync', { accountId: id })).body.error.code).toBe('INBOX_DISABLED');
    const up = await connect('owner', { accountId: id, inbox: true }); expect(up.c.params.scope).toContain('gmail.readonly'); expect(up.cb.status).toBe(200); expect((await accounts())[0].inboxEnabled).toBe(true);
    expect((await call(tok.owner, 'POST', '/api/email/inbox/sync', { accountId: id })).body).toEqual({ inserted: 1 }); expect((await call(tok.owner, 'POST', '/api/email/inbox/sync', { accountId: id })).body).toEqual({ inserted: 0 });
    const l = await call(tok.owner, 'POST', '/api/email/inbox/list', { accountId: id }); expect(l.body.messages[0]).toMatchObject({ subject: 'Date change', fromEmail: 'ali@example.com', bodyText: 'Please change my date', isRead: false });
    cloud.refresh.get(box.decrypt((await estore.getAccount(id)).refreshTokenEnc)).scopes = ['https://www.googleapis.com/auth/gmail.send']; const lost = await call(tok.owner, 'POST', '/api/email/inbox/sync', { accountId: id }); expect(lost.body.error.code).toBe('SCOPE'); expect((await accounts())[0].inboxEnabled).toBe(false);
  });

  it('Outlook / Microsoft 365: connect and send over HTTPS with attachments as Graph JSON', async () => {
    const r = await connect('owner', { provider: 'outlook', email: 'office@agency.onmicrosoft.com' }); expect(r.cb.status).toBe(200); expect(r.c.params.scope).toContain('Mail.Send'); expect(r.c.params.scope).not.toContain('Mail.Read');
    const up = await call(tok.owner, 'POST', '/api/documents/upload', { clientDocId: uid(), name: 'Quote.pdf', module: 'invoices', recordRef: 'Q-1', contentBase64: pdf('q').toString('base64') });
    const s = await send(tok.owner, { cc: ['c@x.com'], bcc: ['hidden@x.com'], attachmentIds: [up.body.document.id], bodyHtml: '<b>Hello</b>' }); expect(s.body.message.status).toBe('Sent'); const g = cloud.graph[0];
    expect(g.message).toMatchObject({ subject: 'Booking BK-1025 confirmed', body: { contentType: 'HTML', content: '<b>Hello</b>' }, toRecipients: [{ emailAddress: { address: 'ali@example.com' } }], bccRecipients: [{ emailAddress: { address: 'hidden@x.com' } }] });
    expect(g.message.attachments[0]).toMatchObject({ name: 'Quote.pdf', contentType: 'application/pdf' }); expect(Buffer.from(g.message.attachments[0].contentBytes, 'base64').equals(pdf('q'))).toBe(true); expect(g.saveToSentItems).toBe(true);
    expect((await call(tok.owner, 'POST', '/api/email/oauth/start', { provider: 'outlook', enableInbox: true })).status).toBe(400);
  });

  it('SMTP is an optional adapter: off unless the server allows it; the password is stored encrypted', async () => {
    const mk = () => call(tok.owner, 'POST', '/api/email/accounts/smtp', { host: 'smtp.example.com', port: 587, email: 'mail@agency.com', username: 'mail@agency.com', password: 'S3cret-Pass!' });
    const off = createProviders({ fetch: cloud.fetch, google: null, microsoft: null }); const svc2 = createEmailService({ store: estore, providers: off, box, users: store, auth, documents: docs, now: () => T }); const d2 = createDispatcher({ auth, store, config: { requireHttps: true }, email: svc2, now: () => T });
    const blocked = await d2.dispatch({ method: 'POST', path: '/api/email/accounts/smtp', body: { host: 'smtp.example.com', port: 587, email: 'mail@agency.com', password: 'x' }, headers: { authorization: `Bearer ${tok.owner}`, 'x-forwarded-proto': 'https' }, ip: '1.1.1.1' }); expect(blocked.status).toBe(400); expect(blocked.body.error.code).toBe('SMTP_DISABLED');
    const r = await mk(); expect(r.status).toBe(200); expect(JSON.stringify(r.body)).not.toContain('S3cret'); const raw = (await estore.listAccounts())[0]; expect(raw.refreshTokenEnc).not.toContain('S3cret'); expect(box.decrypt(raw.refreshTokenEnc)).toBe('S3cret-Pass!');
    smtpOn = true; const s = await send(tok.owner, { bcc: ['hidden@x.com'] }); expect(s.body.message.status).toBe('Sent'); expect(smtpCalls[0].smtp).toMatchObject({ host: 'smtp.example.com', port: 587, password: 'S3cret-Pass!' }); expect(smtpCalls[0].env.to).toEqual(['ali@example.com', 'hidden@x.com']); expect(smtpCalls[0].raw).not.toContain('hidden@x.com');
    smtpOn = false; const f = await send(tok.owner); expect(f.body.message.status).toBe('Failed');
    for (const bad of [{ host: 'x', port: 587 }, { host: 'smtp.example.com', port: 0 }, { host: 'smtp.example.com', port: 587, email: 'bad' }]) expect((await call(tok.owner, 'POST', '/api/email/accounts/smtp', { password: 'x', email: 'a@b.com', ...bad })).status).toBe(400);
  });

  it('templates: managed with edit permission; rendering escapes values (no HTML injection) and keeps the subject on one line', async () => {
    const t = await call(tok.officer, 'POST', '/api/email/templates/save', { name: 'Booking confirmation', category: 'Booking', subject: 'Booking {{booking_no}} for {{customer_name}}', bodyHtml: '<p>Dear {{customer_name}}, booking {{booking_no}} is confirmed. {{missing}}</p>' }); expect(t.status).toBe(200);
    const r = await call(tok.officer, 'POST', '/api/email/templates/render', { templateId: t.body.template.id, vars: { customer_name: '<script>alert(1)</script>Ali\r\nBcc: x@y.com', booking_no: 'BK-1025' } });
    expect(r.body.bodyHtml).toBe('<p>Dear &lt;script&gt;alert(1)&lt;/script&gt;Ali\r\nBcc: x@y.com, booking BK-1025 is confirmed. </p>'); expect(r.body.subject).toBe('Booking BK-1025 for <script>alert(1)</script>Ali Bcc: x@y.com'); expect(r.body.subject).not.toMatch(/[\r\n]/);
    const upd = await call(tok.officer, 'POST', '/api/email/templates/save', { id: t.body.template.id, name: 'Confirmation v2', category: 'Booking', subject: 's', bodyHtml: 'b', isEnabled: false }); expect(upd.body.template).toMatchObject({ name: 'Confirmation v2', isEnabled: false });
    expect((await call(tok.officer, 'POST', '/api/email/templates/render', { templateId: t.body.template.id, vars: {} })).status).toBe(404); expect((await call(tok.acct, 'GET', '/api/email/templates')).status).toBe(403);
    for (const bad of [{}, { name: 'x', category: 'c', subject: 'a\nb', bodyHtml: 'x' }, { name: 'x', category: 'c', subject: 's', bodyHtml: '' }]) expect((await call(tok.officer, 'POST', '/api/email/templates/save', bad)).status).toBe(400);
    expect((await call(tok.officer, 'POST', '/api/email/templates/delete', { id: t.body.template.id })).body).toEqual({ ok: true }); expect((await call(tok.officer, 'GET', '/api/email/templates')).body.templates).toEqual([]);
  });

  it('history: filter by status, booking, customer, date and text; secrets never appear in any response', async () => {
    await connect(); await send(tok.owner, { relatedBooking: 'BK-1', relatedCustomer: 'C-1', subject: 'Visa documents' }); cloud.fail.status = 429; await send(tok.owner, { relatedBooking: 'BK-2', to: ['sara@example.com'], subject: 'Hotel voucher' }); cloud.fail.status = 0;
    const L = (f) => call(tok.officer, 'POST', '/api/email/messages/list', f).then((r) => r.body.messages.map((m) => m.subject));
    expect(await L({})).toEqual(['Hotel voucher', 'Visa documents']); expect(await L({ status: 'Failed' })).toEqual(['Hotel voucher']); expect(await L({ relatedBooking: 'BK-1' })).toEqual(['Visa documents']); expect(await L({ relatedCustomer: 'C-1' })).toEqual(['Visa documents']); expect(await L({ q: 'SARA' })).toEqual(['Hotel voucher']); expect(await L({ from: new Date(T + 3600e3).toISOString() })).toEqual([]);
    expect((await call(tok.officer, 'POST', '/api/email/messages/list', { status: 'weird' })).status).toBe(400); expect((await call(tok.officer, 'POST', '/api/email/messages/list', { from: 'x' })).status).toBe(400);
    const all = JSON.stringify([(await call(tok.owner, 'GET', '/api/email/overview')).body, (await call(tok.owner, 'POST', '/api/email/messages/list', {})).body]); const rt = box.decrypt((await estore.listAccounts())[0].refreshTokenEnc); expect(all).not.toContain(rt); expect(all).not.toMatch(/refreshToken|v1\.[A-Za-z0-9_-]{10}/);
  });

  it('not configured: without a Google client or encryption key the endpoints explain it instead of failing; every endpoint but the callback needs sign-in', async () => {
    const none = createEmailService({ store: estore, providers: createProviders({ fetch: cloud.fetch }), box: null, users: store, auth, now: () => T }); const d2 = createDispatcher({ auth, store, config: { requireHttps: true }, email: none, now: () => T });
    const r = await d2.dispatch({ method: 'POST', path: '/api/email/oauth/start', body: { provider: 'gmail' }, headers: { authorization: `Bearer ${tok.owner}`, 'x-forwarded-proto': 'https' }, ip: '1.1.1.1' }); expect(r.status).toBe(503); expect(r.body.error.code).toBe('NOT_CONFIGURED');
    const bare = createEmailService({ store: estore, providers: createProviders({ fetch: cloud.fetch }), box, users: store, auth, now: () => T }); const d3 = createDispatcher({ auth, store, config: { requireHttps: true }, email: bare, now: () => T });
    expect((await d3.dispatch({ method: 'POST', path: '/api/email/oauth/start', body: { provider: 'gmail' }, headers: { authorization: `Bearer ${tok.owner}`, 'x-forwarded-proto': 'https' }, ip: '1.1.1.1' })).status).toBe(503);
    for (const [m, p] of [['GET', '/api/email/overview'], ['POST', '/api/email/oauth/start'], ['POST', '/api/email/accounts/disconnect'], ['POST', '/api/email/accounts/smtp'], ['POST', '/api/email/send'], ['POST', '/api/email/retry'], ['POST', '/api/email/resend'], ['POST', '/api/email/messages/list'], ['GET', '/api/email/templates'], ['POST', '/api/email/inbox/sync']]) expect((await call(null, m, p, {})).status).toBe(401);
    expect((await callback({})).status).toBe(400);
  });

  it('the sign-in page never reflects raw input and has a locked-down content policy', async () => {
    const r = await callback({ state: '<script>alert(1)</script>', code: '"><img src=x>' }); expect(r.html).not.toContain('<script>alert'); expect(r.headers['Content-Security-Policy']).toContain("default-src 'none'"); expect(r.headers['Referrer-Policy']).toBe('no-referrer');
    await connect(); const s = await call(tok.owner, 'POST', '/api/email/oauth/start', { provider: 'gmail' }); let last; for (let i = 0; i < 12; i++) last = await callback({ state: `x${i}`, code: 'c' }); expect(last.status).toBe(400); expect(last.html).toContain('Too many'); void s;
  });
});
