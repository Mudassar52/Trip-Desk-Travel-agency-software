const { createMemoryStore } = require('../database/memoryStore');
const { createMemoryChatStore } = require('../chat/memoryChatStore');
const { createMemoryActivityStore } = require('../activity/memoryActivityStore');
const { createActivityService } = require('../activity/activityService');
const { createChatService } = require('../chat/chatService');
const { createAuthService } = require('../services/authService');
const { createDispatcher } = require('../http/dispatch');
const { seedRoles } = require('../services/bootstrap');
const { hashPassword } = require('../security/password');

const FAST = { N: 1024, r: 8, p: 1 };
const dev = (n) => `${String(n).repeat(8)}-${String(n).repeat(4)}-4${String(n).repeat(3)}-8${String(n).repeat(3)}-${String(n).repeat(12)}`;
let k = 0; const cm = () => `eeeeeeee-eeee-4eee-8eee-${String(++k).padStart(12, '0')}`;

describe('internal team chat', () => {
  let T; let store; let cstore; let astore; let auth; let chat; let d; let pushed; let tok; let who;
  const call = (t, p, body) => d.dispatch({ method: body === undefined ? 'GET' : 'POST', path: `/api/chat/${p}`, body, headers: { authorization: `Bearer ${t}`, 'x-forwarded-proto': 'https' }, ip: '1.1.1.1' });
  const login = async (u, n) => (await auth.login({ username: u, password: 'Correct-Pass-1', device: { id: dev(n) } })).accessToken;
  const direct = async (a, b) => (await call(tok[a], 'conversations/direct', { userId: who[b] })).body.conversationId;
  const say = (n, c, text, extra = {}) => call(tok[n], 'messages/send', { conversationId: c, clientMsgId: cm(), body: text, ...extra });

  beforeEach(async () => {
    k = 0; T = Date.parse('2026-12-04T09:00:00Z'); pushed = [];
    store = createMemoryStore(); cstore = createMemoryChatStore({ now: () => T }); astore = createMemoryActivityStore({ now: () => T });
    auth = createAuthService({ store, now: () => T, config: { jwtSecret: 'chat'.repeat(10), hashParams: FAST } });
    const activity = createActivityService({ store: astore, users: store, auth, now: () => T });
    chat = createChatService({ store: cstore, users: store, auth, now: () => T, notify: (ids, n) => activity.notify(ids, n), clearAlerts: (uid, c) => activity.clearAbout(uid, 'chat_message', 'chat', c), publish: (u, m) => pushed.push([u, m]), online: () => ['x'] });
    d = createDispatcher({ auth, store, config: { requireHttps: true }, chat, activity, now: () => T });
    const roles = await seedRoles(store); const mk = (u, r) => store.createUser({ username: u, fullName: u[0].toUpperCase() + u.slice(1), roleId: roles[r], passwordHash: hashPassword('Correct-Pass-1', FAST) });
    await mk('owner', 'Owner'); await mk('admin', 'Administrator'); await mk('officer', 'Booking Officer'); await mk('sara', 'Booking Officer'); await mk('acct', 'Accountant');
    tok = {}; who = {}; let n = 1; for (const u of ['owner', 'admin', 'officer', 'sara', 'acct']) { tok[u] = await login(u, n++); who[u] = (await auth.authenticate(tok[u])).userId; }
  });

  it('one-to-one: open, send, the other person sees it with unread count, real-time push without a bell notification', async () => {
    const c = await direct('officer', 'sara'); expect((await direct('sara', 'officer'))).toBe(c);      // same conversation from either side
    const r = await say('officer', c, 'Salam 👋 سلام'); expect(r.status).toBe(200); expect(r.body.message).toMatchObject({ body: 'Salam 👋 سلام', status: 'sent', senderId: who.officer });
    const list = (await call(tok.sara, 'conversations')).body; expect(list.unreadTotal).toBe(1); expect(list.conversations[0]).toMatchObject({ kind: 'direct', name: 'Officer', unread: 1 }); expect(list.conversations[0].lastMessage.preview).toBe('Salam 👋 سلام');
    expect((await call(tok.officer, 'conversations')).body.unreadTotal).toBe(0);
    expect(pushed.filter(([u, m]) => m.kind === 'chat.message').map(([u]) => u)).toEqual([who.sara]);
    expect((await call(tok.sara, 'messages/list', { conversationId: c })).body.messages[0].body).toBe('Salam 👋 سلام');
    const notes = await astore.listNotifications(who.sara, {}); expect(notes.notifications).toEqual([]);
    expect((await call(tok.sara, 'conversations')).body.online).toEqual(['x']);
  });

  it('delivery and read receipts: sent -> delivered -> read, and "mark unread" does not un-read it for the sender', async () => {
    const c = await direct('officer', 'sara'); const m = (await say('officer', c, 'hi')).body.message; const status = async () => (await call(tok.officer, 'messages/list', { conversationId: c })).body.messages[0].status;
    expect(await status()).toBe('sent'); await call(tok.sara, 'delivered', { conversationId: c, upToSeq: m.seq }); expect(await status()).toBe('delivered');
    await call(tok.sara, 'read', { conversationId: c, upToSeq: m.seq }); expect(await status()).toBe('read'); expect((await call(tok.sara, 'conversations')).body.unreadTotal).toBe(0);
    expect(pushed.some(([u, x]) => u === who.officer && x.kind === 'chat.read' && x.userId === who.sara)).toBe(true);
    await call(tok.sara, 'unread', { conversationId: c, fromSeq: m.seq }); expect((await call(tok.sara, 'conversations')).body.unreadTotal).toBe(1); expect(await status()).toBe('read');
  });

  it('offline messages: the same message sent again (client id) is stored and delivered once', async () => {
    const c = await direct('officer', 'sara'); const body = { conversationId: c, clientMsgId: cm(), body: 'typed offline' };
    const a = await call(tok.officer, 'messages/send', body); const b = await call(tok.officer, 'messages/send', body);
    expect(a.body.duplicate).toBe(false); expect(b.body.duplicate).toBe(true); expect(b.body.message.id).toBe(a.body.message.id);
    expect((await call(tok.sara, 'messages/list', { conversationId: c })).body.messages).toHaveLength(1);
    expect(pushed.filter(([, m]) => m.kind === 'chat.message')).toHaveLength(1); expect((await astore.unreadCount(who.sara))).toBe(0);
  });

  it('reconnect: sync returns what was missed (new, edited, deleted) and counts as delivery', async () => {
    const c = await direct('officer', 'sara'); const first = (await say('officer', c, 'one')).body.message; const base = (await call(tok.sara, 'sync', { since: 0 })).body; const rev = base.revision;
    expect(base.messages.map((m) => m.body)).toEqual(['one']);
    await say('officer', c, 'two'); await call(tok.officer, 'messages/edit', { messageId: first.id, body: 'one (fixed)' }); const three = (await say('officer', c, 'three')).body.message; await call(tok.officer, 'messages/delete', { messageId: three.id });
    const missed = (await call(tok.sara, 'sync', { since: rev })).body; expect(missed.messages.map((m) => [m.body, m.deleted])).toEqual([['two', false], ['one (fixed)', false], [null, true]]); expect(missed.more).toBe(false);
    expect((await call(tok.officer, 'messages/list', { conversationId: c })).body.messages[1].status).toBe('delivered');
    expect((await call(tok.sara, 'sync', { since: missed.revision })).body.messages).toEqual([]);
  });

  it('privacy: nobody outside a direct conversation can see it - not even the Owner or an administrator', async () => {
    const c = await direct('officer', 'sara'); await say('officer', c, 'private words about salary'); const m = (await call(tok.officer, 'messages/list', { conversationId: c })).body.messages[0];
    for (const who2 of ['owner', 'admin', 'acct']) {
      expect((await call(tok[who2], 'messages/list', { conversationId: c })).status).toBe(404); expect((await call(tok[who2], 'messages/send', { conversationId: c, clientMsgId: cm(), body: 'x' })).status).toBe(404);
      expect((await call(tok[who2], 'admin/read', { conversationId: c })).status).toBe(who2 === 'acct' ? 403 : 404); expect((await call(tok[who2], 'messages/history', { messageId: m.id })).status).toBe(404);
      expect((await call(tok[who2], 'search', { query: 'salary' })).body.messages).toEqual([]); expect(JSON.stringify((await call(tok[who2], 'conversations')).body)).not.toMatch(/salary/);
      expect((await call(tok[who2], 'sync', { since: 0 })).body.messages).toEqual([]);
    }
    expect((await call(tok.admin, 'admin/groups')).body.groups).toEqual([]);
  });

  it('groups: only the Owner / administrator create and manage them; members chat; non-members cannot', async () => {
    expect((await call(tok.officer, 'groups', { name: 'Booking Team', memberIds: [who.sara] })).status).toBe(403);
    const g = (await call(tok.owner, 'groups', { name: 'Booking Team', memberIds: [who.officer, who.sara] })).body.conversationId;
    await say('officer', g, 'team message'); expect((await call(tok.sara, 'conversations')).body.conversations.find((x) => x.id === g)).toMatchObject({ kind: 'group', name: 'Booking Team', unread: 1 });
    expect((await call(tok.acct, 'messages/list', { conversationId: g })).status).toBe(404);
    await call(tok.admin, 'groups/members', { id: g, add: [who.acct] }); expect((await say('acct', g, 'joined')).status).toBe(200);
    expect((await call(tok.acct, 'messages/list', { conversationId: g })).body.messages.map((m) => m.body)).toEqual(['team message', 'joined']);      // history is visible after joining; unread starts at the join
    expect((await call(tok.acct, 'conversations')).body.unreadTotal).toBe(0);
    await call(tok.owner, 'groups/members', { id: g, remove: [who.acct] }); expect((await call(tok.acct, 'messages/list', { conversationId: g })).status).toBe(404);
    expect((await call(tok.officer, 'groups/members', { id: g, add: [who.acct] })).status).toBe(403);
    for (const bad of [{ name: 'x' }, { name: 'ok name', memberIds: ['nope'] }, { name: 'ok name', retentionDays: 5 }]) expect((await call(tok.owner, 'groups', bad)).status).toBe(400);
  });

  it('a group can be limited to admins posting; archived groups are read-only', async () => {
    const g = (await call(tok.owner, 'groups', { name: 'Notices', memberIds: [who.officer], onlyAdminsPost: true })).body.conversationId;
    expect((await say('officer', g, 'can I?')).status).toBe(403); expect((await say('owner', g, 'notice')).status).toBe(200);
    await call(tok.owner, 'groups/update', { id: g, onlyAdminsPost: false }); expect((await say('officer', g, 'now yes')).status).toBe(200);
    await call(tok.owner, 'groups/update', { id: g, archived: true }); expect((await say('officer', g, 'archived')).status).toBe(403);
  });

  it('Owner / administrator can read a GROUP read-only (audited) but a normal member cannot use the admin screens', async () => {
    const g = (await call(tok.owner, 'groups', { name: 'Accounts', memberIds: [who.acct] })).body.conversationId; await say('acct', g, 'ledger note');
    expect((await call(tok.admin, 'admin/groups')).body.groups).toEqual([{ id: g, name: 'Accounts', members: 2, memberList: [{ userId: who.admin ? expect.any(String) : expect.any(String), name: expect.any(String), role: 'admin' }, { userId: who.acct, name: 'Acct', role: 'member' }], onlyAdminsPost: false, retentionDays: null, archived: false }]);
    expect((await call(tok.admin, 'admin/read', { conversationId: g })).body.messages.map((m) => m.body)).toEqual(['ledger note']);
    expect((await store.listAudit()).map((a) => a.action)).toContain('chat.group_read_by_manager');
    expect((await call(tok.acct, 'admin/groups')).status).toBe(403); expect((await call(tok.sara, 'admin/read', { conversationId: g })).status).toBe(403);
  });

  it('booking reference: the recipient sees it and whether they may open it; the reference is validated', async () => {
    const c = await direct('officer', 'sara'); const ok = await say('officer', c, 'Please check Booking BK-1025. Customer wants a date change.', { ref: { type: 'booking', id: 'BK-1025', label: 'Ali Raza - Umrah' } });
    expect(ok.body.message.ref).toEqual({ type: 'booking', id: 'BK-1025', label: 'Ali Raza - Umrah' }); expect(ok.body.message.refAccess).toBe(true);
    const c2 = await direct('officer', 'acct'); await say('officer', c2, 'see', { ref: { type: 'customer', id: 'C-9', label: 'x' } });
    const seen = (await call(tok.acct, 'messages/list', { conversationId: c2 })).body.messages[0]; expect(seen.refAccess).toBe(true);
    expect((await say('officer', c, 'x', { ref: { type: 'invoice', id: '1' } })).status).toBe(400); expect((await say('officer', c, 'x', { ref: { type: 'booking', id: '' } })).status).toBe(400);
    const sales = await store.createUser({ username: 'sales', fullName: 'Sales', roleId: (await store.findRoleByName('Sales Agent')).id, passwordHash: hashPassword('Correct-Pass-1', FAST) }); tok.sales = await login('sales', 9); who.sales = sales;
    const c3 = await direct('officer', 'sales'); await say('officer', c3, 'quote', { ref: { type: 'booking', id: 'BK-1' } }); expect((await call(tok.sales, 'messages/list', { conversationId: c3 })).body.messages[0].refAccess).toBe(true);
    const roRole = await store.findRoleByName('Read Only Staff'); await store.setRolePermissions(roRole.id, {}); const ro = await store.createUser({ username: 'noaccess', fullName: 'No', roleId: roRole.id, passwordHash: hashPassword('Correct-Pass-1', FAST) }); tok.ro = await login('noaccess', 10); who.ro = ro;
    const c4 = await direct('officer', 'ro'); await say('officer', c4, 'look', { ref: { type: 'booking', id: 'BK-1' } }); expect((await call(tok.ro, 'messages/list', { conversationId: c4 })).body.messages[0].refAccess).toBe(false);
  });

  it('reply, forward, edit with history, delete and pin follow the rules', async () => {
    const c = await direct('officer', 'sara'); const g = (await call(tok.owner, 'groups', { name: 'Ops', memberIds: [who.officer, who.sara] })).body.conversationId;
    const m = (await say('officer', c, 'original')).body.message; const re = await say('sara', c, 'answer', { replyTo: m.id }); expect(re.body.message.replyTo).toBe(m.id);
    const other = (await say('officer', g, 'in group')).body.message; expect((await say('sara', c, 'bad reply', { replyTo: other.id })).status).toBe(400);
    const f = await call(tok.sara, 'messages/forward', { messageId: m.id, toConversationId: g, clientMsgId: cm() }); expect(f.body.message).toMatchObject({ body: 'original', forwardedFrom: m.id });
    expect((await call(tok.acct, 'messages/forward', { messageId: m.id, toConversationId: g, clientMsgId: cm() })).status).toBe(404);
    expect((await call(tok.sara, 'messages/edit', { messageId: m.id, body: 'hacked' })).status).toBe(403);
    await call(tok.officer, 'messages/edit', { messageId: m.id, body: 'original v2' }); await call(tok.officer, 'messages/edit', { messageId: m.id, body: 'original v3' });
    expect((await call(tok.officer, 'messages/history', { messageId: m.id })).body.edits.map((e) => e.oldBody)).toEqual(['original', 'original v2']); expect((await call(tok.sara, 'messages/history', { messageId: m.id })).status).toBe(403);
    expect((await call(tok.sara, 'messages/list', { conversationId: c })).body.messages[0]).toMatchObject({ body: 'original v3', edited: true });
    expect((await call(tok.sara, 'messages/delete', { messageId: m.id })).status).toBe(403);
    expect((await call(tok.officer, 'messages/pin', { messageId: m.id })).body.message.pinned).toBe(true); expect((await call(tok.sara, 'messages/list', { conversationId: c })).body.pinned).toHaveLength(1);
    expect((await call(tok.sara, 'messages/pin', { messageId: other.id })).status).toBe(403); expect((await call(tok.owner, 'messages/pin', { messageId: other.id })).status).toBe(200);
    expect((await call(tok.officer, 'messages/delete', { messageId: m.id })).status).toBe(200); const after = (await call(tok.sara, 'messages/list', { conversationId: c })).body; expect(after.messages[0]).toMatchObject({ body: null, deleted: true }); expect(after.pinned).toEqual([]);
    expect((await call(tok.officer, 'messages/edit', { messageId: m.id, body: 'zombie' })).status).toBe(400);
    expect((await call(tok.admin, 'messages/delete', { messageId: other.id })).status).toBe(200); expect((await store.listAudit()).map((a) => a.action)).toContain('chat.message_deleted_by_manager');
  });

  it('search finds only the person\'s own conversations', async () => {
    const c = await direct('officer', 'sara'); const c2 = await direct('acct', 'owner'); await say('officer', c, 'Passport for Ali'); await say('acct', c2, 'passport fees');
    expect((await call(tok.sara, 'search', { query: 'PASSPORT' })).body.messages.map((m) => m.body)).toEqual(['Passport for Ali']); expect((await call(tok.sara, 'search', { query: 'a' })).status).toBe(400);
    expect((await call(tok.owner, 'search', { query: 'passport', conversationId: c2 })).body.messages.map((m) => m.body)).toEqual(['passport fees']);
  });

  it('the Owner can switch staff-to-staff direct messages off; staff can still reach management', async () => {
    expect((await call(tok.officer, 'settings', { staffDirectMessages: false })).status).toBe(403); await call(tok.owner, 'settings', { staffDirectMessages: false });
    expect((await call(tok.officer, 'conversations/direct', { userId: who.sara })).status).toBe(403); expect((await call(tok.officer, 'conversations/direct', { userId: who.owner })).status).toBe(200); expect((await call(tok.officer, 'conversations/direct', { userId: who.admin })).status).toBe(200);
    expect((await call(tok.owner, 'settings', { staffDirectMessages: 'no' })).status).toBe(400); expect((await call(tok.sara, 'settings')).body.staffDirectMessages).toBe(false);
    expect((await call(tok.officer, 'conversations/direct', { userId: who.officer })).status).toBe(400);
  });

  it('reported messages: members report, only management sees and resolves them', async () => {
    const c = await direct('officer', 'sara'); const m = (await say('officer', c, 'rude words')).body.message;
    expect((await call(tok.sara, 'messages/report', { messageId: m.id, reason: 'abusive' })).body.reported).toBe(true); expect((await call(tok.sara, 'messages/report', { messageId: m.id, reason: 'abusive again' })).body.reported).toBe(false);
    expect((await call(tok.officer, 'messages/report', { messageId: m.id, reason: 'self' })).status).toBe(400); expect((await call(tok.acct, 'messages/report', { messageId: m.id, reason: 'spy' })).status).toBe(404);
    expect((await call(tok.sara, 'reports/list', {})).status).toBe(403); const list = (await call(tok.owner, 'reports/list', { status: 'open' })).body.reports; expect(list).toHaveLength(1); expect(list[0]).toMatchObject({ reporterName: 'Sara', senderName: 'Officer', messageBody: 'rude words', conversationName: 'Private conversation', conversationKind: 'direct' }); expect(JSON.stringify(list)).not.toMatch(/conversationId/);
    expect((await astore.listNotifications(who.owner, { unreadOnly: true })).notifications.some((n) => n.type === 'chat_report')).toBe(false);
    expect((await call(tok.owner, 'reports/resolve', { id: list[0].id, note: 'talked to them' })).body.resolved).toBe(true); expect((await call(tok.owner, 'reports/list', { status: 'open' })).body.reports).toEqual([]);
  });

  it('retention: management removes old group messages by each group\'s own period; direct chats are never touched', async () => {
    const g = (await call(tok.owner, 'groups', { name: 'Old', memberIds: [who.officer], retentionDays: 30 })).body.conversationId; const c = await direct('officer', 'sara');
    await say('officer', g, 'old group msg'); await say('officer', c, 'old direct msg'); T += 40 * 86400000; tok.owner = await login('owner', 1); tok.officer = await login('officer', 3); await say('officer', g, 'fresh group msg');
    expect((await call(tok.officer, 'retention/run', {})).status).toBe(403); expect((await call(tok.owner, 'retention/run', {})).body.removed).toBe(1);
    expect((await call(tok.officer, 'messages/list', { conversationId: g })).body.messages.map((m) => m.body)).toEqual(['fresh group msg']); expect((await call(tok.officer, 'messages/list', { conversationId: c })).body.messages.map((m) => m.body)).toEqual(['old direct msg']);
  });

  it('input checks: empty / huge messages, bad ids; a failing push or notification never fails the send', async () => {
    const c = await direct('officer', 'sara');
    for (const body of ['', '   ', 'x'.repeat(4001)]) expect((await say('officer', c, body)).status).toBe(400);
    expect((await call(tok.officer, 'messages/send', { conversationId: 'nope', clientMsgId: cm(), body: 'x' })).status).toBe(400); expect((await call(tok.officer, 'messages/send', { conversationId: c, clientMsgId: 'nope', body: 'x' })).status).toBe(400);
    const broken = createChatService({ store: cstore, users: store, auth, now: () => T, publish: () => { throw new Error('socket down'); }, notify: async () => { throw new Error('notify down'); } });
    expect((await broken.send(await auth.authenticate(tok.officer), { conversationId: c, clientMsgId: cm(), body: 'still saved' })).message.body).toBe('still saved');
  });

  it('clear respects membership, search, unread counts and new messages',async()=>{
    const c=await direct('officer','sara')
    const m=(await say('officer',c,'testing')).body.message
    await call(tok.sara,'hide',{ids:[c],messageId:m.id})
    expect((await call(tok.sara,'search',{query:'testing'})).body.messages).toEqual([])
    expect((await call(tok.sara,'conversations')).body.unreadTotal).toBe(0)
    await call(tok.sara,'hide',{ids:[c]})
    expect((await call(tok.sara,'conversations')).body.conversations).toEqual([])
    expect((await call(tok.officer,'messages/list',{conversationId:c})).body.messages).toHaveLength(1)
    await say('officer',c,'again')
    expect((await call(tok.sara,'conversations')).body.unreadTotal).toBe(1)
    expect((await call(tok.sara,'messages/list',{conversationId:c})).body.messages).toHaveLength(1)
  })
  it('only management can delete groups',async()=>{
    const id=(await call(tok.owner,'groups',{name:'Team',memberIds:[who.sara]})).body.conversationId
    expect((await call(tok.sara,'groups/remove',{id})).status).toBe(403)
    expect((await call(tok.owner,'groups/remove',{id})).status).toBe(200)
    expect((await call(tok.owner,'admin/groups')).body.groups).toEqual([])
  })
  it('self profile changes cannot grant roles or expose contact details in chat',async()=>{
    const r=await call(tok.sara,'profile',{displayName:'Sara A',email:'s@example.org',roleId:who.owner})
    expect(r.body.displayName).toBe('Sara A')
    const person=(await call(tok.officer,'people')).body.people.find(p=>p.id===who.sara)
    expect(person.name).toBe('Sara A');expect(person.email).toBeUndefined()
    expect((await call(tok.sara,'admin/groups')).status).toBe(403)
  })
  it('chat unread counts stay out of the bell', async () => {
    const c = await direct('officer', 'sara'); const c2 = await direct('officer', 'acct'); await say('officer', c, 'one'); await say('officer', c, 'two'); await say('officer', c2, 'other chat');
    expect((await call(tok.sara, 'conversations')).body.unreadTotal).toBe(2); expect((await astore.unreadCount(who.sara))).toBe(0); const m = (await call(tok.sara, 'messages/list', { conversationId: c })).body.messages;
    await call(tok.sara, 'read', { conversationId: c, upToSeq: m[1].seq }); expect(await astore.unreadCount(who.sara)).toBe(0); expect(await astore.unreadCount(who.acct)).toBe(0);
  });

  it('people directory: everyone signed in can pick who to chat with (active people, role, online); the Owner\'s switch limits staff to management', async () => {
    const all = (await call(tok.officer, 'people')).body.people; expect(all.map((x) => x.name)).toEqual(['Acct', 'Admin', 'Owner', 'Sara']); expect(all.find((x) => x.name === 'Owner')).toMatchObject({ role: 'Owner', online: false }); expect(all.some((x) => x.id === who.officer)).toBe(false);
    await call(tok.owner, 'settings', { staffDirectMessages: false }); expect((await call(tok.officer, 'people')).body.people.map((x) => x.name)).toEqual(['Admin', 'Owner']); expect((await call(tok.owner, 'people')).body.people).toHaveLength(4);
    await store.updateUser(who.sara, { isActive: false }); expect((await call(tok.owner, 'people')).body.people.map((x) => x.name)).not.toContain('Sara');
  });

  it('every chat endpoint needs a signed-in person; sending is rate limited', async () => {
    for (const [m, p] of [['GET', 'conversations'], ['POST', 'conversations/direct'], ['POST', 'messages/send'], ['POST', 'sync'], ['POST', 'search'], ['GET', 'admin/groups'], ['POST', 'retention/run'], ['GET', 'online'], ['GET', 'people']])
      expect((await d.dispatch({ method: m, path: `/api/chat/${p}`, body: {}, headers: { 'x-forwarded-proto': 'https' }, ip: '4.4.4.4' })).status).toBe(401);
    const c = await direct('officer', 'sara'); let last; for (let i = 0; i < 125; i++) last = await say('officer', c, `m${i}`); expect(last.status).toBe(429);
  });
});
