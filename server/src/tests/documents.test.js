const fs = require('fs'); const os = require('os'); const path = require('path'); const crypto = require('crypto');
const { createMemoryStore } = require('../database/memoryStore'); const { createMemoryDocumentStore } = require('../documents/memoryDocumentStore'); const { createMemoryChatStore } = require('../chat/memoryChatStore');
const { createFileStorage } = require('../documents/fileStorage'); const { createDocumentService } = require('../documents/documentService'); const { createChatService } = require('../chat/chatService');
const { createAuthService } = require('../services/authService'); const { createDispatcher } = require('../http/dispatch'); const { seedRoles } = require('../services/bootstrap'); const { hashPassword } = require('../security/password');

const FAST = { N: 1024, r: 8, p: 1 };
const dev = (n) => `${String(n).repeat(8)}-${String(n).repeat(4)}-4${String(n).repeat(3)}-8${String(n).repeat(3)}-${String(n).repeat(12)}`;
const pdf = (label) => Buffer.from(`%PDF-1.7\n% ${label}\n%%EOF`); const png = () => Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('imagedata')]);
let k = 0; const uid = () => crypto.randomUUID();

describe('documents and attachments', () => {
  let store; let dstore; let cstore; let storage; let root; let auth; let d; let tok; let who; let chat;
  const call = (t, method, p, body) => d.dispatch({ method, path: p, body, headers: { authorization: `Bearer ${t}`, 'x-forwarded-proto': 'https' }, ip: '1.1.1.1' });
  const login = async (u, n) => (await auth.login({ username: u, password: 'Correct-Pass-1', device: { id: dev(n) } })).accessToken;
  const up = (t, o = {}) => { const buf = o.buf || pdf(`doc ${++k}`); return call(t, 'POST', '/api/documents/upload', { clientDocId: uid(), name: 'Passport Ali.pdf', module: 'travellers', recordRef: 'T-1', contentBase64: buf.toString('base64'), ...o, buf: undefined }); };

  beforeEach(async () => {
    k = 0; root = fs.mkdtempSync(path.join(os.tmpdir(), 'docs-')); storage = createFileStorage(root);
    store = createMemoryStore(); dstore = createMemoryDocumentStore(); cstore = createMemoryChatStore();
    auth = createAuthService({ store, config: { jwtSecret: 'docs'.repeat(10), hashParams: FAST } });
    const documents = createDocumentService({ store: dstore, storage, users: store, auth, chatConversation: (id) => cstore.getConversation(id) });
    chat = createChatService({ store: cstore, users: store, auth, documents: dstore });
    d = createDispatcher({ auth, store, config: { requireHttps: true }, documents, chat });
    const roles = await seedRoles(store); const mk = (u, r) => store.createUser({ username: u, fullName: u, roleId: roles[r], passwordHash: hashPassword('Correct-Pass-1', FAST) });
    await mk('owner', 'Owner'); await mk('ops', 'Operations Staff'); await mk('sales', 'Sales Agent'); await mk('acct', 'Accountant'); await mk('officer', 'Booking Officer');
    tok = {}; who = {}; let n = 1; for (const u of ['owner', 'ops', 'sales', 'acct', 'officer']) { tok[u] = await login(u, n++); who[u] = (await auth.authenticate(tok[u])).userId; }
  });

  it('upload, list, download: the bytes come back exactly, as an attachment with the real type; storage holds them under a random key', async () => {
    const buf = pdf('passport'); const r = await up(tok.ops, { buf }); expect(r.status).toBe(200); expect(r.body.duplicate).toBe(false);
    expect(r.body.document).toMatchObject({ name: 'Passport Ali.pdf', mime: 'application/pdf', size: buf.length, version: 1, module: 'travellers', recordRef: 'T-1' }); expect(JSON.stringify(r.body)).not.toMatch(/storageKey|storage_key/);
    expect(r.body.document.sha256).toBe(crypto.createHash('sha256').update(buf).digest('hex'));
    const l = await call(tok.ops, 'POST', '/api/documents/list', { module: 'travellers', recordRef: 'T-1' }); expect(l.body.documents.map((x) => x.id)).toEqual([r.body.document.id]);
    const g = await call(tok.ops, 'GET', `/api/documents/${r.body.document.id}/download`); expect(g.status).toBe(200); expect(g.file.buffer.equals(buf)).toBe(true); expect(g.file).toMatchObject({ mime: 'application/pdf', name: 'Passport Ali.pdf' });
    const files = []; const walk = (p) => fs.readdirSync(p, { withFileTypes: true }).forEach((e) => (e.isDirectory() ? walk(path.join(p, e.name)) : files.push(path.join(p, e.name)))); walk(root); expect(files).toHaveLength(1); expect(files[0]).not.toMatch(/Passport/);
  });

  it('permissions follow the record\'s module: operations may handle traveller documents, sales and accountants may not', async () => {
    expect((await up(tok.ops)).status).toBe(200); expect((await up(tok.sales)).status).toBe(403);       // Sales Agent: travellers is view only
    const first = (await call(tok.ops, 'POST', '/api/documents/list', { module: 'travellers', recordRef: 'T-1' })).body.documents[0];
    expect((await call(tok.sales, 'POST', '/api/documents/list', { module: 'travellers', recordRef: 'T-1' })).status).toBe(200);             // view allowed
    expect((await call(tok.officer, 'POST', '/api/documents/list', { module: 'tasks', recordRef: 'x' })).status).toBe(200);
    expect((await call(tok.sales, 'GET', `/api/documents/${first.id}/download`)).status).toBe(200);
    expect((await call(tok.acct, 'GET', `/api/documents/${first.id}/download`)).status).toBe(403);                                           // Accountant has no travellers access
    expect((await call(tok.acct, 'POST', '/api/documents/delete', { id: first.id })).status).toBe(403); expect((await call(tok.sales, 'POST', '/api/documents/delete', { id: first.id })).status).toBe(403);
    expect((await up(tok.ops, { module: 'nonsense' })).status).toBe(400);
  });

  it('the same upload twice is one document and one stored file; the same bytes on the same record is also one', async () => {
    const buf = pdf('same'); const id = uid(); const a = await up(tok.ops, { buf, clientDocId: id }); const b = await up(tok.ops, { buf, clientDocId: id }); const c = await up(tok.ops, { buf, name: 'copy.pdf' });
    expect(b.body.duplicate).toBe(true); expect(b.body.document.id).toBe(a.body.document.id); expect(c.body.duplicate).toBe(true); expect(c.body.document.id).toBe(a.body.document.id);
    const files = []; const walk = (p) => fs.readdirSync(p, { withFileTypes: true }).forEach((e) => (e.isDirectory() ? walk(path.join(p, e.name)) : files.push(e.name))); walk(root); expect(files).toHaveLength(1);
    expect((await up(tok.ops, { buf, recordRef: 'T-2' })).body.duplicate).toBe(false);
  });

  it('versions: replacing a document adds version 2; listing shows the newest; both can be seen with includeVersions', async () => {
    const v1 = (await up(tok.ops, { buf: pdf('v1') })).body.document; const v2 = await up(tok.ops, { buf: pdf('v2'), replaces: v1.id }); expect(v2.body.document).toMatchObject({ version: 2, groupId: v1.groupId });
    expect((await call(tok.ops, 'POST', '/api/documents/list', { module: 'travellers', recordRef: 'T-1' })).body.documents.map((x) => x.version)).toEqual([2]);
    expect((await call(tok.ops, 'POST', '/api/documents/list', { module: 'travellers', recordRef: 'T-1', includeVersions: true })).body.documents.map((x) => x.version)).toEqual([1, 2]);
    expect((await call(tok.ops, 'GET', `/api/documents/${v1.id}/download`)).file.buffer.equals(pdf('v1'))).toBe(true);
    expect((await up(tok.ops, { buf: pdf('v3'), replaces: v1.id, recordRef: 'T-9' })).status).toBe(404); expect((await up(tok.ops, { buf: pdf('v3'), replaces: 'nope' })).status).toBe(404);
  });

  it('what is refused: wrong type, disguised files, empty, too big, bad base64, damaged in transit, bad names', async () => {
    expect((await up(tok.ops, { buf: Buffer.from('MZ\x90\x00 program'), name: 'virus.pdf' })).status).toBe(415); expect((await up(tok.ops, { buf: pdf('x'), name: 'a.exe' })).status).toBe(415);
    expect((await up(tok.ops, { buf: png(), name: 'photo.pdf' })).status).toBe(415); expect((await up(tok.ops, { buf: png(), name: 'photo.png' })).status).toBe(200);
    expect((await up(tok.ops, { buf: Buffer.alloc(0) })).status).toBe(400); expect((await up(tok.ops, { buf: Buffer.concat([Buffer.from('%PDF-'), Buffer.alloc(8 * 1024 * 1024)]) })).status).toBe(413);
    expect((await up(tok.ops, { contentBase64: 'not base64!!' })).status).toBe(400); expect((await up(tok.ops, { sha256: 'a'.repeat(64) })).status).toBe(400); expect((await up(tok.ops, { clientDocId: 'x' })).status).toBe(400);
    const ok = await up(tok.ops, { name: '..\\..\\etc\\passwd-scan.pdf', buf: pdf('traversal') }); expect(ok.body.document.name).toBe('passwd-scan.pdf');
    expect((await up(tok.ops, { name: '' })).status).toBe(400);
  });

  it('a correct checksum is accepted; a file changed on disk is refused at download and the failure is audited', async () => {
    const buf = pdf('sum'); const sha = crypto.createHash('sha256').update(buf).digest('hex'); const r = await up(tok.ops, { buf, sha256: sha }); expect(r.status).toBe(200);
    const key = (await dstore.get(r.body.document.id)).storageKey; fs.writeFileSync(path.join(root, key), pdf('tampered'));
    const g = await call(tok.ops, 'GET', `/api/documents/${r.body.document.id}/download`); expect(g.status).toBe(500); expect(g.file).toBeUndefined(); expect((await store.listAudit()).map((a) => a.action)).toContain('document.integrity_failure');
  });

  it('delete: only with delete permission; the file disappears for everyone, history is kept and audited', async () => {
    const r = (await up(tok.ops)).body.document; expect((await call(tok.ops, 'POST', '/api/documents/delete', { id: r.id })).status).toBe(403);       // Operations: documents/travellers are WORK, not delete
    expect((await call(tok.owner, 'POST', '/api/documents/delete', { id: r.id })).status).toBe(200); expect((await call(tok.ops, 'GET', `/api/documents/${r.id}/download`)).status).toBe(404);
    expect((await call(tok.ops, 'POST', '/api/documents/list', { module: 'travellers', recordRef: 'T-1' })).body.documents).toEqual([]); expect((await store.listAudit()).map((a) => a.action)).toEqual(expect.arrayContaining(['document.uploaded', 'document.deleted']));
    expect((await call(tok.owner, 'POST', '/api/documents/delete', { id: r.id })).status).toBe(404);
  });

  it('sync of metadata: a person gets changes only for modules they may view, including new versions and deletions', async () => {
    const a = (await up(tok.ops, { buf: pdf('a') })).body.document; await up(tok.ops, { buf: pdf('b'), module: 'flights', recordRef: 'F-1' });
    const ops = (await call(tok.ops, 'POST', '/api/documents/changes', { since: 0 })).body; expect(ops.documents.map((x) => x.module)).toEqual(['travellers', 'flights']);
    expect((await call(tok.acct, 'POST', '/api/documents/changes', { since: 0 })).body.documents).toEqual([]); expect((await call(tok.sales, 'POST', '/api/documents/changes', { since: 0 })).body.documents.map((x) => x.module)).toEqual(['travellers']);
    await call(tok.owner, 'POST', '/api/documents/delete', { id: a.id }); const later = (await call(tok.ops, 'POST', '/api/documents/changes', { since: ops.revision })).body; expect(later.documents.map((x) => [x.id, x.deleted])).toEqual([[a.id, true]]);
    expect((await call(tok.ops, 'POST', '/api/documents/changes', { since: -1 })).status).toBe(400);
  });

  describe('chat attachments', () => {
    const conv = async (a, b) => (await call(tok[a], 'POST', '/api/chat/conversations/direct', { userId: who[b] })).body.conversationId;
    const upChat = (t, c, buf = pdf(`chat ${++k}`), name = 'quote.pdf') => call(t, 'POST', '/api/documents/upload', { clientDocId: uid(), name, module: 'chat', recordRef: c, contentBase64: buf.toString('base64') });
    it('members can attach and download; strangers cannot even tell the file exists', async () => {
      const c = await conv('ops', 'sales'); const up1 = await upChat(tok.ops, c); expect(up1.status).toBe(200);
      const m = await call(tok.ops, 'POST', '/api/chat/messages/send', { conversationId: c, clientMsgId: uid(), body: '', attachmentIds: [up1.body.document.id] }); expect(m.status).toBe(200); expect(m.body.message.attachments).toEqual([{ id: up1.body.document.id, name: 'quote.pdf', mime: 'application/pdf', size: up1.body.document.size }]);
      expect((await call(tok.sales, 'GET', `/api/documents/${up1.body.document.id}/download`)).status).toBe(200); expect((await call(tok.sales, 'POST', '/api/chat/messages/list', { conversationId: c })).body.messages[0].attachments).toHaveLength(1);
      for (const who2 of ['owner', 'acct']) { expect((await call(tok[who2], 'GET', `/api/documents/${up1.body.document.id}/download`)).status).toBe(404); expect((await upChat(tok[who2], c)).status).toBe(404); expect((await call(tok[who2], 'POST', '/api/documents/list', { module: 'chat', recordRef: c })).status).toBe(404); }
      expect((await call(tok.sales, 'GET', '/api/chat/conversations')).body.conversations[0].lastMessage.preview).toBe('Attachment');
    });
    it('only your own upload to THIS conversation can be attached; limits and forwarding are enforced', async () => {
      const c = await conv('ops', 'sales'); const c2 = await conv('ops', 'acct'); const mine = (await upChat(tok.ops, c)).body.document; const theirs = (await upChat(tok.sales, c)).body.document; const other = (await upChat(tok.ops, c2)).body.document;
      const send = (ids, t = tok.ops, conv2 = c) => call(t, 'POST', '/api/chat/messages/send', { conversationId: conv2, clientMsgId: uid(), body: 'see', attachmentIds: ids });
      expect((await send([theirs.id])).status).toBe(400); expect((await send([other.id])).status).toBe(400); expect((await send(['nope'])).status).toBe(400); expect((await send(Array(6).fill(mine.id))).status).toBe(400); expect((await send('x')).status).toBe(400);
      const ok = await send([mine.id]); expect(ok.status).toBe(200); expect((await call(tok.ops, 'POST', '/api/chat/messages/forward', { messageId: ok.body.message.id, toConversationId: c2, clientMsgId: uid() })).status).toBe(400);
      expect((await call(tok.ops, 'POST', '/api/chat/messages/send', { conversationId: c, clientMsgId: uid(), body: '' })).status).toBe(400);
    });
    it('a person removed from a group loses access to its files; the uploader or management can delete them', async () => {
      const g = (await call(tok.owner, 'POST', '/api/chat/groups', { name: 'Ops team', memberIds: [who.ops, who.sales] })).body.conversationId; const f = (await upChat(tok.ops, g)).body.document;
      expect((await call(tok.sales, 'GET', `/api/documents/${f.id}/download`)).status).toBe(200); await call(tok.owner, 'POST', '/api/chat/groups/members', { id: g, remove: [who.sales] }); expect((await call(tok.sales, 'GET', `/api/documents/${f.id}/download`)).status).toBe(404);
      expect((await call(tok.ops, 'POST', '/api/documents/delete', { id: (await upChat(tok.ops, g)).body.document.id })).status).toBe(200); expect((await call(tok.owner, 'POST', '/api/documents/delete', { id: f.id })).status).toBe(200);
    });
  });

  it('every document endpoint needs a signed-in person; uploads are rate limited', async () => {
    for (const [m, p] of [['POST', '/api/documents/upload'], ['POST', '/api/documents/list'], ['POST', '/api/documents/delete'], ['POST', '/api/documents/changes'], ['GET', `/api/documents/${uid()}/download`]]) expect((await d.dispatch({ method: m, path: p, body: {}, headers: { 'x-forwarded-proto': 'https' }, ip: '5.5.5.5' })).status).toBe(401);
    let last; for (let i = 0; i < 32; i++) last = await up(tok.ops, { buf: pdf(`rl${i}`) }); expect(last.status).toBe(429);
  });
});
