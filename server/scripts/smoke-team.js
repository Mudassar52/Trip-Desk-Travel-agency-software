/* End-to-end check of a RUNNING server: staff, chat (HTTP + WebSocket), activity, notifications, attendance.
   BASE_URL=http://localhost:3000 SMOKE_USER=ali SMOKE_PASSWORD='...' node scripts/smoke-team.js   (needs devDependency socket.io-client) */
const crypto = require('crypto'); const { io } = require('socket.io-client');
const BASE = process.env.BASE_URL || 'http://localhost:3000'; const OWNER = { u: process.env.SMOKE_USER, p: process.env.SMOKE_PASSWORD };
let failed = 0; const ok = (c, m) => { console.log(`${c ? 'PASS' : 'FAIL'}  ${m}`); if (!c) failed += 1; };
async function api(path, { method = 'POST', token, body } = {}) {
  const r = await fetch(BASE + path, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: r.status, body: await r.json().catch(() => ({})) };
}
const login = async (u, p) => { const r = await api('/api/auth/login', { body: { username: u, password: p, device: { id: crypto.randomUUID(), name: `smoke ${u}`, platform: 'test' } } }); if (r.status !== 200) throw new Error(`login ${u}: ${r.status} ${JSON.stringify(r.body)}`); return r.body; };
const waitFor = (s, ev, ms = 4000) => new Promise((res, rej) => { const t = setTimeout(() => rej(new Error(`timeout ${ev}`)), ms); s.once(ev, (d) => { clearTimeout(t); res(d); }); });
(async () => {
  const run = Date.now().toString(36); const pw = 'Smoke-Staff-Pass-1';
  const owner = await login(OWNER.u, OWNER.p);
  const roles = (await api('/api/roles', { method: 'GET', token: owner.accessToken })).body.roles; const officerRole = roles.find((r) => r.name === 'Booking Officer').id;
  const mk = async (name) => { const r = await api('/api/users', { token: owner.accessToken, body: { username: `${name}.${run}`, fullName: `${name} ${run}`, roleId: officerRole, temporaryPassword: pw } }); ok(r.status === 201, `create staff ${name}`); const l = await login(`${name}.${run}`, pw); const t = l.accessToken;
    const ch = await api('/api/auth/change-password', { token: t, body: { oldPassword: pw, newPassword: `${pw}-changed` } }); ok(ch.status === 200, `${name} changes the temporary password`); const l2 = await login(`${name}.${run}`, `${pw}-changed`); return { id: r.body.id, token: l2.accessToken }; };
  const sara = await mk('Sara'); const bilal = await mk('Bilal');

  const s = io(BASE, { auth: { token: sara.token }, transports: ['websocket'], reconnection: false }); await waitFor(s, 'connect'); ok(true, 'Sara connects over WebSocket');
  const noToken = io(BASE, { auth: {}, transports: ['websocket'], reconnection: false }); const e = await waitFor(noToken, 'connect_error'); ok(e.message === 'unauthorized', 'WebSocket without a token is refused'); noToken.close();

  const conv = await api('/api/chat/conversations/direct', { token: bilal.token, body: { userId: sara.id } }); ok(conv.status === 200, 'Bilal opens a direct chat with Sara');
  const ppl = await api('/api/chat/people', { method: 'GET', token: sara.token }); ok(ppl.status === 200 && ppl.body.people.some((x) => x.id === bilal.id), 'Sara can find Bilal in the chat directory');
  const cmid = crypto.randomUUID(); const got = waitFor(s, 'chat.message');
  const sent = await api('/api/chat/messages/send', { token: bilal.token, body: { conversationId: conv.body.conversationId, clientMsgId: cmid, body: 'Please check Booking BK-1025 ✈️', ref: { type: 'booking', id: 'BK-1025', label: 'test' } } }); ok(sent.status === 200, 'message sent');
  const m = await got; ok(m.message.body.includes('BK-1025') && m.message.ref.id === 'BK-1025', 'Sara receives it in real time with the booking reference');
  const again = await api('/api/chat/messages/send', { token: bilal.token, body: { conversationId: conv.body.conversationId, clientMsgId: cmid, body: 'Please check Booking BK-1025 ✈️' } }); ok(again.body.duplicate === true, 'sending the same message again is recognised as a duplicate');
  const list = await api('/api/chat/conversations', { method: 'GET', token: sara.token }); ok(list.body.unreadTotal === 1, 'Sara has 1 unread message');
  await api('/api/chat/read', { token: sara.token, body: { conversationId: conv.body.conversationId, upToSeq: m.message.seq } }); ok((await api('/api/chat/conversations', { method: 'GET', token: sara.token })).body.unreadTotal === 0, 'unread goes to 0 after reading');
  ok((await api('/api/chat/messages/list', { token: owner.accessToken, body: { conversationId: conv.body.conversationId } })).status === 404, 'the Owner cannot read a private direct chat');

  const ev = { id: crypto.randomUUID(), action: 'payment.received', module: 'payments', recordRef: 'PAY-1', origin: 'online', success: true, occurredAt: new Date().toISOString() };
  ok((await api('/api/activity', { token: sara.token, body: { events: [ev] } })).body.recorded === 1, 'Sara records an activity'); ok((await api('/api/activity', { token: sara.token, body: { events: [ev] } })).body.recorded === 0, 'same activity again is not recorded twice');
  ok((await api('/api/activity/summary', { token: owner.accessToken, body: {} })).body.total >= 1, 'Owner sees the activity summary'); ok((await api('/api/activity/summary', { token: sara.token, body: {} })).status === 403, 'staff cannot see the summary');
  ok((await api('/api/notifications/unread-count', { method: 'GET', token: owner.accessToken })).body.unread >= 1, 'Owner got a notification about the payment');

  const iso = (d) => new Date(d).toISOString(); const t0 = Date.now() - 3 * 3600e3;
  await api('/api/attendance/events', { token: sara.token, body: { events: [{ id: crypto.randomUUID(), type: 'login', at: iso(t0) }] } });
  const seg = await api('/api/attendance/segments', { token: sara.token, body: { segments: [{ id: crypto.randomUUID(), state: 'active', module: 'bookings', startAt: iso(t0), endAt: iso(t0 + 2 * 3600e3) }, { id: crypto.randomUUID(), state: 'idle', startAt: iso(t0 + 2 * 3600e3), endAt: iso(t0 + 2.5 * 3600e3) }] } }); ok(seg.body.recorded === 2, 'attendance segments recorded');
  ok((await api('/api/attendance/heartbeat', { token: sara.token, body: { state: 'active', module: 'bookings' } })).status === 200, 'heartbeat accepted');
  const live = await api('/api/attendance/live', { method: 'GET', token: owner.accessToken }); const row = live.body.rows.find((r) => r.name === `Sara ${run}`); ok(row && row.status === 'active' && row.activeMs >= 2 * 3600e3 - 1000, 'live board shows Sara active with her active time');
  ok((await api('/api/attendance/live', { method: 'GET', token: sara.token })).status === 403, 'staff cannot open the live board');
  const pdf = Buffer.from('%PDF-1.7\n% smoke test file\n%%EOF'); const sha = crypto.createHash('sha256').update(pdf).digest('hex');
  const upl = await api('/api/documents/upload', { token: bilal.token, body: { clientDocId: crypto.randomUUID(), name: 'quote.pdf', module: 'chat', recordRef: conv.body.conversationId, contentBase64: pdf.toString('base64'), sha256: sha } }); ok(upl.status === 200 && upl.body.document.size === pdf.length, 'Bilal uploads a PDF to the chat');
  const withFile = await api('/api/chat/messages/send', { token: bilal.token, body: { conversationId: conv.body.conversationId, clientMsgId: crypto.randomUUID(), body: '', attachmentIds: [upl.body.document.id] } }); ok(withFile.status === 200 && withFile.body.message.attachments.length === 1, 'message with the attachment is sent');
  const dl = await fetch(`${BASE}/api/documents/${upl.body.document.id}/download`, { headers: { Authorization: `Bearer ${sara.token}` } }); const bytes = Buffer.from(await dl.arrayBuffer());
  ok(dl.status === 200 && bytes.equals(pdf) && /attachment/.test(dl.headers.get('content-disposition')) && dl.headers.get('content-type') === 'application/pdf', 'Sara downloads the identical file as an attachment');
  ok((await fetch(`${BASE}/api/documents/${upl.body.document.id}/download`, { headers: { Authorization: `Bearer ${owner.accessToken}` } })).status === 404, 'the Owner (not in that chat) cannot download it');
  ok((await fetch(`${BASE}/api/documents/${upl.body.document.id}/download`)).status === 401, 'download without sign-in is refused');
  ok((await api('/api/documents/upload', { token: bilal.token, body: { clientDocId: crypto.randomUUID(), name: 'x.pdf', module: 'chat', recordRef: conv.body.conversationId, contentBase64: Buffer.from('MZ not a pdf').toString('base64') } })).status === 415, 'a disguised program is refused');
  const ov = await api('/api/email/overview', { method: 'GET', token: owner.accessToken }); ok(ov.status === 200 && ov.body.encryption === true, 'email overview works and token encryption is configured');
  if (ov.body.configured && ov.body.configured.gmail) { const st = await api('/api/email/oauth/start', { token: owner.accessToken, body: { provider: 'gmail' } }); const u = st.status === 200 ? new URL(st.body.authUrl) : null;
    ok(u && u.host === 'accounts.google.com' && u.searchParams.get('code_challenge_method') === 'S256' && !/readonly/.test(u.searchParams.get('scope')) && !u.searchParams.get('client_secret'), 'Google sign-in link: PKCE, send-only scope, no secret in it'); }
  ok((await api('/api/email/oauth/start', { token: sara.token, body: { provider: 'gmail' } })).status === 403, 'staff cannot start an email connection');
  const cb = await fetch(`${BASE}/api/email/oauth/callback?state=forged&code=x`); ok(cb.status === 400 && /default-src 'none'/.test(cb.headers.get('content-security-policy') || ''), 'a forged sign-in callback is refused with a locked-down page');
  s.close(); console.log(failed ? `\n${failed} CHECK(S) FAILED` : '\nALL CHECKS PASSED'); process.exit(failed ? 1 : 0);
})().catch((e) => { console.error('ERROR', e.message); process.exit(1); });
