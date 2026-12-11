const http = require('http');
const { Server } = require('socket.io'); const { io: connect } = require('socket.io-client');
const { createMemoryStore } = require('../database/memoryStore');
const { createMemoryChatStore } = require('../chat/memoryChatStore');
const { createMemoryActivityStore } = require('../activity/memoryActivityStore');
const { createActivityService } = require('../activity/activityService');
const { createChatService } = require('../chat/chatService');
const { createGateway } = require('../chat/gateway');
const { createAuthService } = require('../services/authService');
const { createDispatcher } = require('../http/dispatch');
const { seedRoles } = require('../services/bootstrap');
const { hashPassword } = require('../security/password');

const FAST = { N: 1024, r: 8, p: 1 };
const dev = (n) => `${String(n).repeat(8)}-${String(n).repeat(4)}-4${String(n).repeat(3)}-8${String(n).repeat(3)}-${String(n).repeat(12)}`;
let k = 0; const cm = () => `eeeeeeee-eeee-4eee-8eee-${String(++k).padStart(12, '0')}`;
const waitFor = (sock, ev, ms = 3000) => new Promise((res, rej) => { const t = setTimeout(() => rej(new Error(`timed out waiting for ${ev}`)), ms); sock.once(ev, (d) => { clearTimeout(t); res(d); }); });
const quiet = (sock, ev, ms = 300) => new Promise((res, rej) => { const f = () => rej(new Error(`unexpected ${ev}`)); sock.once(ev, f); setTimeout(() => { sock.off(ev, f); res(true); }, ms); });

describe('real-time channel (real Socket.IO server and clients)', () => {
  let server; let io; let gw; let url; let store; let auth; let d; let tok; let who; let sockets; let chatStore; let activityStore;
  const call = (t, p, body) => d.dispatch({ method: body === undefined ? 'GET' : 'POST', path: `/api/chat/${p}`, body, headers: { authorization: `Bearer ${t}`, 'x-forwarded-proto': 'https' }, ip: '1.1.1.1' });
  const login = async (u, n) => (await auth.login({ username: u, password: 'Correct-Pass-1', device: { id: dev(n) } })).accessToken;
  const open = async (name) => { const s = connect(url, { auth: { token: tok[name] }, transports: ['websocket'], reconnection: false, forceNew: true }); sockets.push(s); await waitFor(s, 'connect'); return s; };

  beforeEach(async () => {
    k = 0; sockets = []; store = createMemoryStore(); chatStore = createMemoryChatStore(); activityStore = createMemoryActivityStore();
    auth = createAuthService({ store, config: { jwtSecret: 'gate'.repeat(10), hashParams: FAST } });
    server = http.createServer(); io = new Server(server, { serveClient: false }); await new Promise((r) => server.listen(0, '127.0.0.1', r)); url = `http://127.0.0.1:${server.address().port}`;
    gw = createGateway({ io, auth, store, authCheckMs: 3600000, typingPerSecond: 3, memberIdsOf: async (uid, cid) => { const c = await chatStore.getConversation(cid); return c && c.members.some((m) => m.userId === uid) ? c.members.map((m) => m.userId) : null; } });
    const activity = createActivityService({ store: activityStore, users: store, auth, publish: gw.publish });
    const chat = createChatService({ store: chatStore, users: store, auth, publish: gw.publish, notify: (ids, n) => activity.notify(ids, n), online: gw.onlineUserIds });
    d = createDispatcher({ auth, store, config: { requireHttps: true }, chat, activity });
    const roles = await seedRoles(store); const mk = (u, r) => store.createUser({ username: u, fullName: u[0].toUpperCase() + u.slice(1), roleId: roles[r], passwordHash: hashPassword('Correct-Pass-1', FAST) });
    await mk('owner', 'Owner'); await mk('officer', 'Booking Officer'); await mk('sara', 'Booking Officer'); await mk('acct', 'Accountant');
    tok = {}; who = {}; let n = 1; for (const u of ['owner', 'officer', 'sara', 'acct']) { tok[u] = await login(u, n++); who[u] = (await auth.authenticate(tok[u])).userId; }
  });
  afterEach(async () => { for (const s of sockets) s.close(); gw.close(); await new Promise((r) => server.close(r)); });

  it('refuses connections without a valid token', async () => {
    for (const a of [{}, { token: 'garbage' }, { token: 123 }]) { const s = connect(url, { auth: a, transports: ['websocket'], reconnection: false, forceNew: true }); sockets.push(s); const e = await waitFor(s, 'connect_error'); expect(e.message).toBe('unauthorized'); }
    await auth.logout({ refreshToken: (await auth.login({ username: 'sara', password: 'Correct-Pass-1', device: { id: dev(7) } })).refreshToken });
  });

  it('a message sent through the API arrives instantly on the other person\'s socket - and only on theirs', async () => {
    const sara = await open('sara'); const officer = await open('officer'); const acct = await open('acct');
    const c = (await call(tok.officer, 'conversations/direct', { userId: who.sara })).body.conversationId;
    const got = waitFor(sara, 'chat.message'); const note = waitFor(sara, 'notification'); const none = quiet(acct, 'chat.message');
    await call(tok.officer, 'messages/send', { conversationId: c, clientMsgId: cm(), body: 'Please check BK-1025', ref: { type: 'booking', id: 'BK-1025' } });
    const m = await got; expect(m.message).toMatchObject({ body: 'Please check BK-1025', senderId: who.officer, ref: { type: 'booking', id: 'BK-1025' }, refAccess: true });
    expect((await note).notification).toMatchObject({ type: 'chat_message', title: 'Officer' }); await none;
    const read = waitFor(officer, 'chat.read'); await call(tok.sara, 'read', { conversationId: c, upToSeq: m.message.seq }); expect((await read)).toMatchObject({ userId: who.sara, upToSeq: m.message.seq });
  });

  it('typing indicator goes only to the other members of that conversation, and outsiders are ignored', async () => {
    const sara = await open('sara'); const officer = await open('officer'); const acct = await open('acct');
    const c = (await call(tok.officer, 'conversations/direct', { userId: who.sara })).body.conversationId;
    const t = waitFor(sara, 'chat.typing'); const nope = quiet(acct, 'chat.typing'); const self = quiet(officer, 'chat.typing');
    officer.emit('typing', { conversationId: c, typing: true }); expect(await t).toMatchObject({ conversationId: c, userId: who.officer, typing: true }); await nope; await self;
    const spoof = quiet(sara, 'chat.typing'); acct.emit('typing', { conversationId: c, typing: true }); await spoof;           // acct is not a member
    officer.emit('typing', 'garbage'); officer.emit('typing', { conversationId: 123 });
  });

  it('presence: others are told when someone comes online or goes offline, and the list is available', async () => {
    const sara = await open('sara'); const p = waitFor(sara, 'chat.presence'); const officer = await open('officer'); expect(await p).toMatchObject({ userId: who.officer, online: true });
    expect(gw.onlineUserIds().sort()).toEqual([who.officer, who.sara].sort()); expect((await call(tok.sara, 'online')).body.online.sort()).toEqual([who.officer, who.sara].sort());
    const off = waitFor(sara, 'chat.presence'); officer.close(); expect(await off).toMatchObject({ userId: who.officer, online: false }); expect(gw.isOnline(who.officer)).toBe(false);
  });

  it('two windows of the same person count as one person online until both close', async () => {
    const a = await open('sara'); const b = await open('sara'); const watcher = await open('officer'); const gone = quiet(watcher, 'chat.presence', 400);
    a.close(); await gone; expect(gw.isOnline(who.sara)).toBe(true); const off = waitFor(watcher, 'chat.presence'); b.close(); expect(await off).toMatchObject({ userId: who.sara, online: false });
  });

  it('a revoked device or deactivated person is disconnected at the next check', async () => {
    const sara = await open('sara'); const acct = await open('acct'); const owner = await auth.authenticate(tok.owner);
    const rev = waitFor(sara, 'auth.revoked'); const dis = waitFor(sara, 'disconnect'); await auth.revokeDevice(owner, dev(3)); await gw.checkNow(); await rev; await dis;
    const rev2 = waitFor(acct, 'auth.revoked'); await auth.setUserActive(owner, who.acct, false); await gw.checkNow(); await rev2; expect(gw.isOnline(who.acct)).toBe(false);
  });

  it('a person who was offline gets everything missed through sync after reconnecting', async () => {
    const c = (await call(tok.officer, 'conversations/direct', { userId: who.sara })).body.conversationId;
    await call(tok.officer, 'messages/send', { conversationId: c, clientMsgId: cm(), body: 'while you were away 1' }); await call(tok.officer, 'messages/send', { conversationId: c, clientMsgId: cm(), body: 'while you were away 2' });
    const s = await open('sara'); const r = await call(tok.sara, 'sync', { since: 0 }); expect(r.body.messages.map((m) => m.body)).toEqual(['while you were away 1', 'while you were away 2']); expect(r.body.unreadTotal).toBe(2); s.close();
  });
});
