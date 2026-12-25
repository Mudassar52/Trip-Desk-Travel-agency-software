const crypto = require('crypto');
const { UUID } = require('../activity/activityCore');
const { AuthError } = require('../services/authService');

class ChatError extends Error { constructor(code, message, status = 400) { super(message); this.code = code; this.status = status; } }
const MANAGE = 'manage_chat'; const MAX_BODY = 4000; const REF_TYPES = { booking: 'bookings', customer: 'customers' };
const DEFAULT_SETTINGS = { staffDirectMessages: true };
const MAX_MEMBERS = 200;

/**
 * Internal chat rules. Privacy: a direct conversation is visible ONLY to its two people - not to the Owner, not to an administrator.
 * Group conversations can be read (read-only, audited) by people with manage_chat. Everything a person may do is decided here from the
 * verified session; the client never supplies who it is.
 */
function createChatService({ store, users, auth, documents = null, clearAlerts = async () => 0, publish = () => {}, online = () => [], now = () => Date.now() }) {
  const iso = () => new Date(now()).toISOString();
  const isMgr = (p) => auth.hasCapability(p, MANAGE);
  const forbid = (m) => { throw new AuthError('FORBIDDEN', m || 'You do not have permission to do that.', 403); };
  const bad = (m) => { throw new ChatError('VALIDATION', m); };
  const push = (ids, msg) => { for (const id of new Set(ids)) { try { publish(id, msg); } catch (_) { /* real time is best effort; the database is the truth */ } } };
  const audit = (action, actor, detail) => (users.appendAudit ? users.appendAudit({ at: iso(), actor_id: actor, action, entity: 'chat', entity_id: detail && detail.conversationId ? String(detail.conversationId) : null, detail }) : null);
  const uuid = (v, n) => { if (!UUID.test(String(v))) bad(`${n} is not valid.`); return String(v).toLowerCase(); };
  const settings = async () => ({ ...DEFAULT_SETTINGS, ...((await store.getSettings()) || {}) });

  async function activeUser(id) { const u = await users.getUserById(id); if (!u || !u.isActive) throw new ChatError('NOT_FOUND', 'That person is not available.', 404); return u; }
  async function conv(p, id, { allowManagerGroup = false } = {}) {
    const c = await store.getConversation(uuid(id, 'conversationId')); if (!c) throw new ChatError('NOT_FOUND', 'Conversation not found.', 404);
    const me = c.members.find((m) => m.userId === p.userId);
    if (!me && !(allowManagerGroup && c.kind === 'group' && isMgr(p))) throw new ChatError('NOT_FOUND', 'Conversation not found.', 404);      // never reveal that a private conversation exists
    return { c, me };
  }

  /** What one person is shown for a message: deleted text hidden, delivery state for their own messages, whether they may open a referenced record. */
  function view(m, c, p) {
    const out = { id: m.id, seq: m.seq, revSeq: m.revSeq, conversationId: m.conversationId, senderId: m.senderId, clientMsgId: m.senderId === p.userId ? m.clientMsgId : undefined, body: m.deletedAt ? null : m.body, deleted: !!m.deletedAt, edited: !!m.editedAt, createdAt: m.createdAt, editedAt: m.editedAt,
      replyTo: m.replyTo, forwardedFrom: m.forwardedFrom, pinned: !!m.pinnedAt && !m.deletedAt, ref: m.deletedAt ? null : m.ref, attachments: m.deletedAt ? [] : (m.attachments || []) };
    if (out.ref) out.refAccess = auth.can(p, REF_TYPES[out.ref.type], 'view');
    if (m.senderId === p.userId) {
      const others = c.members.filter((x) => x.userId !== p.userId);
      out.status = others.length && others.every((x) => x.readSeq >= m.seq) ? 'read' : others.length && others.every((x) => Math.max(x.deliveredSeq, x.readSeq) >= m.seq) ? 'delivered' : 'sent';
    }
    return out;
  }

  async function listConversations(p) {
    const [list, unread] = await Promise.all([store.listConversationsFor(p.userId), store.unreadCounts(p.userId)]);
    const last = await store.lastMessages(list.map((c) => c.id),p.userId); const directory=await users.listUsers();const names=new Map(directory.map(u=>[u.id,u.displayName||u.fullName]));
    const out = list.map((c) => { const other = c.kind === 'direct' ? c.members.find((m) => m.userId !== p.userId) : null; const l = last[c.id];
      return { id: c.id, kind: c.kind, name: c.kind === 'group' ? c.name : (other ? names.get(other.userId) : 'Unknown'), otherUserId: other ? other.userId : null, onlyAdminsPost: c.onlyAdminsPost, retentionDays: c.retentionDays, archived: c.archived,
        members: c.members.map((m) => ({ userId: m.userId, name: names.get(m.userId) || 'Unknown', role: m.role })), unread: unread[c.id] || 0, lastMessage: l ? { id: l.id, senderId: l.senderId, preview: l.deletedAt ? 'Message deleted' : (l.body || (l.attachments?.[0]?.mime==='audio/webm'?'Voice note':'Attachment')).slice(0, 80), createdAt: l.createdAt, seq: l.seq } : null }; });
    return { conversations: out.sort((a, b) => String((b.lastMessage || {}).createdAt || '').localeCompare(String((a.lastMessage || {}).createdAt || ''))), unreadTotal: out.reduce((n, c) => n + c.unread, 0), online: online() };
  }

  async function openDirect(p, otherId) {
    const other = await activeUser(uuid(otherId, 'userId')); if (other.id === p.userId) bad('You cannot chat with yourself.');
    const st = await settings();
    if (!st.staffDirectMessages && !isMgr(p)) { const oa = await users.getAccess(other.id); if (!(oa && (oa.isOwner || (oa.capabilities || []).includes(MANAGE)))) forbid('Direct messages between staff are switched off by the Owner.'); }
    const key = [p.userId, other.id].sort().join(':');
    const r = await store.createConversation({ id: crypto.randomUUID(), kind: 'direct', directKey: key, createdBy: p.userId, members: [{ userId: p.userId }, { userId: other.id }] });
    await store.show?.(r.conversation.id,p.userId);return { conversationId: r.conversation.id, created: r.created };
  }

  async function createGroup(p, { name, memberIds = [], onlyAdminsPost = false, retentionDays = null }) {
    if (!isMgr(p)) forbid(); const n = String(name || '').trim(); if (n.length < 2 || n.length > 80) bad('Group name must be 2 to 80 characters.');
    if (!Array.isArray(memberIds) || memberIds.length > MAX_MEMBERS) bad('memberIds must be a list.');
    if (retentionDays !== null && (!Number.isInteger(retentionDays) || retentionDays < 30)) bad('Keep messages at least 30 days (or leave blank for forever).');
    const ids = [...new Set([p.userId, ...memberIds.map((i) => uuid(i, 'member id'))])]; for (const i of ids) await activeUser(i);
    const r = await store.createConversation({ id: crypto.randomUUID(), kind: 'group', name: n, createdBy: p.userId, onlyAdminsPost: !!onlyAdminsPost, retentionDays, members: ids.map((u) => ({ userId: u, role: u === p.userId ? 'admin' : 'member' })) });
    await audit('chat.group_created', p.userId, { conversationId: r.conversation.id, name: n, members: ids.length }); push(ids, { kind: 'chat.conversation', conversationId: r.conversation.id });
    return { conversationId: r.conversation.id };
  }
  async function updateGroup(p, { id, name, onlyAdminsPost, retentionDays, archived }) {
    if (!isMgr(p)) forbid(); const { c } = await conv(p, id, { allowManagerGroup: true }); if (c.kind !== 'group') bad('Only groups can be changed.');
    const patch = {}; if (name !== undefined) { const n = String(name).trim(); if (n.length < 2 || n.length > 80) bad('Group name must be 2 to 80 characters.'); patch.name = n; }
    if (onlyAdminsPost !== undefined) patch.onlyAdminsPost = !!onlyAdminsPost; if (archived !== undefined) patch.archived = !!archived;
    if (retentionDays !== undefined) { if (retentionDays !== null && (!Number.isInteger(retentionDays) || retentionDays < 30)) bad('Keep messages at least 30 days.'); patch.retentionDays = retentionDays; }
    await store.updateConversation(c.id, patch); await audit('chat.group_updated', p.userId, { conversationId: c.id, ...patch }); push(c.members.map((m) => m.userId), { kind: 'chat.conversation', conversationId: c.id }); return { ok: true };
  }
  async function changeMembers(p, { id, add = [], remove = [], makeAdmin = [], removeAdmin = [] }) {
    if (!isMgr(p)) forbid(); const { c } = await conv(p, id, { allowManagerGroup: true }); if (c.kind !== 'group') bad('Only groups have members to manage.');
    const all = [add, remove, makeAdmin, removeAdmin]; if (all.some((l) => !Array.isArray(l))) bad('Member lists must be arrays.');
    const before = c.members.map((m) => m.userId);
    for (const u of add) { await activeUser(uuid(u, 'member id')); await store.addMember(c.id, u); }
    for (const u of remove) await store.removeMember(c.id, uuid(u, 'member id'));
    for (const u of makeAdmin) if (before.includes(u) || add.includes(u)) await store.setMemberRole(c.id, u, 'admin');
    for (const u of removeAdmin) await store.setMemberRole(c.id, u, 'member');
    await audit('chat.members_changed', p.userId, { conversationId: c.id, add, remove, makeAdmin, removeAdmin });
    push([...before, ...add], { kind: 'chat.conversation', conversationId: c.id }); return { ok: true };
  }

  function checkRef(ref) {
    if (ref === undefined || ref === null) return null; if (typeof ref !== 'object' || !REF_TYPES[ref.type]) bad('Reference type must be booking or customer.');
    const id = String(ref.id || '').trim(); if (!id || id.length > 60) bad('Reference id is required.'); return { type: ref.type, id, label: String(ref.label || '').slice(0, 120) };
  }
  async function checkAttachments(p, c, ids) {
    if (ids === undefined || ids === null) return null; if (!Array.isArray(ids) || ids.length > 5) bad('You can attach up to 5 files.'); if (!ids.length) return null; if (!documents) bad('Attachments are not available.');
    const out = []; for (const raw of [...new Set(ids)]) { const d = UUID.test(String(raw)) ? await documents.get(String(raw).toLowerCase()) : null;
      if (!d || d.deletedAt || d.module !== 'chat' || d.recordRef !== c.id || d.uploadedBy !== p.userId) bad('An attachment is not valid for this conversation. Upload it to this conversation first.'); out.push({ id: d.id, name: d.name, mime: d.mime, size: d.size }); }
    return out;
  }
  async function send(p, { conversationId, clientMsgId, body, replyTo, ref, attachmentIds }) {
    const { c, me } = await conv(p, conversationId); const cm = uuid(clientMsgId, 'clientMsgId');
    if(c.kind==='direct')await activeUser(c.members.find(m=>m.userId!==p.userId)?.userId);
    const text = typeof body === 'string' ? body.trim() : ''; const attachments = await checkAttachments(p, c, attachmentIds);
    if ((!text && !attachments) || text.length > MAX_BODY) bad(`Message must be 1 to ${MAX_BODY} characters (or carry an attachment).`);
    if (c.archived) forbid('This conversation is archived.'); if (c.onlyAdminsPost && me.role !== 'admin' && !isMgr(p)) forbid('Only admins can post in this group.');
    let rep = null; if (replyTo) { rep = await store.getMessage(uuid(replyTo, 'replyTo')); if (!rep || rep.conversationId !== c.id) bad('You can only reply to a message in the same conversation.'); }
    const r = await store.insertMessage({ id: crypto.randomUUID(), conversationId: c.id, senderId: p.userId, clientMsgId: cm, body: text, replyTo: rep ? rep.id : null, ref: checkRef(ref), attachments });
    if (r.duplicate) return { message: view(r.message, c, p), duplicate: true };      // an offline retry: answered with the original, nothing is delivered twice
    await store.setRead(c.id, p.userId, r.message.seq);
    const fresh = await store.getConversation(c.id); const others = fresh.members.filter((m) => m.userId !== p.userId);
    await deliver(fresh, r.message, others, p);
    return { message: view(r.message, fresh, p), duplicate: false };
  }
  async function deliver(c, message, others, sender) {
    const accessOf = async (uid) => { const a = await users.getAccess(uid); const u = await users.getUserById(uid); return a ? { userId: uid, isOwner: a.isOwner, permissions: a.permissions, capabilities: a.capabilities, fullName: u && u.fullName } : { userId: uid, isOwner: false, permissions: {}, capabilities: [] }; };
    for (const m of others) push([m.userId], { kind: 'chat.message', message: view(message, c, await accessOf(m.userId)) });
  }

  async function listMessages(p, { conversationId, afterSeq, beforeSeq, limit }) {
    const { c } = await conv(p, conversationId);
    const r = await store.listMessages(c.id, { viewer:p.userId,afterSeq: Number(afterSeq) || undefined, beforeSeq: Number(beforeSeq) || undefined, limit: Number(limit) || 50 });
    return { messages: r.messages.map((m) => view(m, c, p)), more: r.more, pinned: (await store.pinned(c.id,p.userId)).map((m) => view(m, c, p)) };
  }
  async function msgFor(p, id, opts) { const m = await store.getMessage(uuid(id, 'messageId')); if (!m) throw new ChatError('NOT_FOUND', 'Message not found.', 404); const { c, me } = await conv(p, m.conversationId, opts); return { m, c, me }; }

  async function edit(p, { messageId, body }) {
    const { m, c } = await msgFor(p, messageId); if (m.senderId !== p.userId) forbid('You can only edit your own messages.'); if (m.deletedAt) bad('A deleted message cannot be edited.');
    if(c.kind==='direct')await activeUser(c.members.find(m=>m.userId!==p.userId)?.userId);
    const text = typeof body === 'string' ? body.trim() : ''; if (!text || text.length > MAX_BODY) bad(`Message must be 1 to ${MAX_BODY} characters.`); if (text === m.body) return { message: view(m, c, p) };
    await store.addEdit(m.id, m.body, iso()); const u = await store.updateMessage(m.id, { body: text, editedAt: iso() }); await fanOut(c, u, 'chat.message.updated'); return { message: view(u, c, p) };
  }
  async function history(p, { messageId }) {
    const { m, c } = await msgFor(p, messageId, { allowManagerGroup: true }); if (m.senderId !== p.userId && !(c.kind === 'group' && isMgr(p))) forbid();
    return { edits: (await store.listEdits(m.id)).map((e) => ({ oldBody: e.oldBody, editedAt: e.editedAt })) };
  }
  async function del(p, { messageId }) {
    const { m, c } = await msgFor(p, messageId, { allowManagerGroup: true }); const byManager = m.senderId !== p.userId;
    if (byManager && !(c.kind === 'group' && isMgr(p))) forbid('You can only delete your own messages.'); if (m.deletedAt) return { ok: true };
    const u = await store.updateMessage(m.id, { deletedAt: iso(), deletedBy: p.userId }); if (byManager) await audit('chat.message_deleted_by_manager', p.userId, { conversationId: c.id, messageId: m.id });
    await fanOut(c, u, 'chat.message.updated'); return { ok: true };
  }
  async function pin(p, { messageId, pinned }) {
    const { m, c, me } = await msgFor(p, messageId); if (m.deletedAt) bad('A deleted message cannot be pinned.');
    if (c.kind === 'group' && !(me.role === 'admin' || isMgr(p))) forbid('Only group admins can pin messages.');
    const u = await store.updateMessage(m.id, pinned === false ? { pinnedAt: null, pinnedBy: null } : { pinnedAt: iso(), pinnedBy: p.userId }); await fanOut(c, u, 'chat.message.updated'); return { message: view(u, c, p) };
  }
  async function forward(p, { messageId, toConversationId, clientMsgId }) {
    const { m } = await msgFor(p, messageId); if (m.deletedAt) bad('A deleted message cannot be forwarded.'); if (m.attachments && m.attachments.length) bad('Messages with attachments cannot be forwarded yet.');
    const to = await conv(p, toConversationId); if(to.c.kind==='direct')await activeUser(to.c.members.find(x=>x.userId!==p.userId)?.userId); if (to.c.archived) forbid('This conversation is archived.'); if (to.c.onlyAdminsPost && to.me.role !== 'admin' && !isMgr(p)) forbid('Only admins can post in this group.');
    const r = await store.insertMessage({ id: crypto.randomUUID(), conversationId: to.c.id, senderId: p.userId, clientMsgId: uuid(clientMsgId, 'clientMsgId'), body: m.body, forwardedFrom: m.id, ref: m.ref });
    const fresh = await store.getConversation(to.c.id); if (r.duplicate) return { message: view(r.message, fresh, p), duplicate: true };
    await store.setRead(fresh.id, p.userId, r.message.seq); await deliver(await store.getConversation(fresh.id), r.message, fresh.members.filter((x) => x.userId !== p.userId), p);
    return { message: view(r.message, fresh, p), duplicate: false };
  }
  async function fanOut(c, message, kind) {
    const fresh = await store.getConversation(c.id);
    for (const m of fresh.members) { const a = await users.getAccess(m.userId); push([m.userId], { kind, message: view(message, fresh, { userId: m.userId, isOwner: !!(a && a.isOwner), permissions: (a && a.permissions) || {}, capabilities: (a && a.capabilities) || [] }) }); }
  }

  const upTo = (v) => { const n = Number(v); if (!Number.isInteger(n) || n < 0) bad('upToSeq must be a whole number.'); return n; };
  async function markRead(p, { conversationId, upToSeq }) {
    const { c } = await conv(p, conversationId); await store.setRead(c.id, p.userId, upTo(upToSeq)); try { await clearAlerts(p.userId, c.id); } catch (_) { /* the chat itself matters more than the bell */ }
    push(c.members.filter((m) => m.userId !== p.userId).map((m) => m.userId), { kind: 'chat.read', conversationId: c.id, userId: p.userId, upToSeq: upTo(upToSeq) }); return { ok: true };
  }
  async function markDelivered(p, { conversationId, upToSeq }) {
    const { c } = await conv(p, conversationId); await store.setDelivered(c.id, p.userId, upTo(upToSeq));
    push(c.members.filter((m) => m.userId !== p.userId).map((m) => m.userId), { kind: 'chat.delivered', conversationId: c.id, userId: p.userId, upToSeq: upTo(upToSeq) }); return { ok: true };
  }
  async function markUnread(p, { conversationId, fromSeq }) { const { c } = await conv(p, conversationId); await store.setUnreadMarker(c.id, p.userId, upTo(fromSeq) - 1); return { ok: true }; }

  /** After a reconnect (or for an offline device): everything that changed in my conversations since revision `since`. Receiving it counts as delivery. */
  async function sync(p, { since = 0 }) {
    const s = Number(since) || 0; const r = await store.syncSince(p.userId, s, 200); const convs = new Map(); const out = [];
    for (const m of r.messages) { if (!convs.has(m.conversationId)) convs.set(m.conversationId, await store.getConversation(m.conversationId)); out.push(view(m, convs.get(m.conversationId), p)); }
    const maxByConv = new Map(); for (const m of r.messages) if (m.senderId !== p.userId) maxByConv.set(m.conversationId, Math.max(maxByConv.get(m.conversationId) || 0, m.seq));
    for (const [cid, seq] of maxByConv) { await store.setDelivered(cid, p.userId, seq); push(convs.get(cid).members.filter((x) => x.userId !== p.userId).map((x) => x.userId), { kind: 'chat.delivered', conversationId: cid, userId: p.userId, upToSeq: seq }); }
    return { messages: out, revision: r.messages.length ? r.messages[r.messages.length - 1].revSeq : s, more: r.more, ...(await listConversations(p)) };
  }
  async function search(p, { query, conversationId }) {
    const q = typeof query === 'string' ? query.trim() : ''; if (q.length < 2 || q.length > 100) bad('Type 2 to 100 characters to search.');
    const rows = await store.search(p.userId, q, { conversationId: conversationId ? uuid(conversationId, 'conversationId') : undefined });
    const cache = new Map(); const out = []; for (const m of rows) { if (!cache.has(m.conversationId)) cache.set(m.conversationId, await store.getConversation(m.conversationId)); out.push(view(m, cache.get(m.conversationId), p)); } return { messages: out };
  }

  async function report(p, { messageId, reason }) {
    const { m, c } = await msgFor(p, messageId); const r = String(reason || '').trim(); if (r.length < 3 || r.length > 300) bad('Say briefly what is wrong (3 to 300 characters).');
    if (m.senderId === p.userId) bad('You cannot report your own message.'); const ok = await store.addReport({ id: crypto.randomUUID(), messageId: m.id, reporterId: p.userId, reason: r });
    return { reported: ok };
  }

  // ---- Owner / administrator controls (groups only; a private direct conversation is never opened here)
  async function adminGroups(p) { if (!isMgr(p)) forbid(); const names = new Map((await users.listUsers()).map((u) => [u.id, u.fullName])); return { groups: (await store.listGroups()).map((c) => ({ id: c.id, name: c.name, members: c.members.length, memberList: c.members.map((m) => ({ userId: m.userId, name: names.get(m.userId) || 'Unknown', role: m.role })), onlyAdminsPost: c.onlyAdminsPost, retentionDays: c.retentionDays, archived: c.archived })) }; }
  async function adminRead(p, { conversationId, beforeSeq, limit }) {
    if (!isMgr(p)) forbid(); const c = await store.getConversation(uuid(conversationId, 'conversationId')); if (!c || c.kind !== 'group') throw new ChatError('NOT_FOUND', 'Group not found.', 404);
    await audit('chat.group_read_by_manager', p.userId, { conversationId: c.id });
    const r = await store.listMessages(c.id, { beforeSeq: Number(beforeSeq) || undefined, limit: Number(limit) || 50 }); return { messages: r.messages.map((m) => view(m, c, p)), more: r.more };
  }
  /** The reports, each with the ONE reported message (what the reporter chose to hand to management) - never the rest of a private conversation. */
  async function reports(p, { status } = {}) {
    if (!isMgr(p)) forbid(); const names = new Map((await users.listUsers()).map((u) => [u.id, u.fullName])); const out = [];
    for (const r of await store.listReports(status === 'open' || status === 'resolved' ? status : undefined)) {
      const m = await store.getMessage(r.messageId); const c = m ? await store.getConversation(m.conversationId) : null;
      out.push({ ...r, reporterName: names.get(r.reporterId) || 'Unknown', senderName: m ? names.get(m.senderId) || 'Unknown' : null, messageBody: m && !m.deletedAt ? m.body : null, conversationName: c ? (c.kind === 'group' ? c.name : 'Private conversation') : null, conversationKind: c ? c.kind : null });
    }
    return { reports: out };
  }
  async function resolveReport(p, { id, note }) { if (!isMgr(p)) forbid(); const ok = await store.resolveReport(uuid(id, 'id'), p.userId, String(note || '').slice(0, 300)); if (ok) await audit('chat.report_resolved', p.userId, { reportId: id }); return { resolved: ok }; }
  async function getSettings(p) { void p; return settings(); }
  async function setSettings(p, d) { if (!isMgr(p)) forbid(); if (typeof (d || {}).staffDirectMessages !== 'boolean') bad('staffDirectMessages must be true or false.'); const v = { staffDirectMessages: d.staffDirectMessages }; await store.setSettings(v); await audit('chat.settings_changed', p.userId, v); return v; }
  /** Retention: removes messages older than each group's own period (direct chats are never touched by this). Owner/administrator only; audited. */
  async function runRetention(p) {
    if (!isMgr(p)) forbid(); let removed = 0;
    for (const c of await store.listGroups()) if (c.retentionDays) removed += await store.pruneConversation(c.id, new Date(now() - c.retentionDays * 86400000).toISOString());
    await audit('chat.retention_run', p.userId, { removed }); return { removed };
  }
  async function onlineList(p) { void p; return { online: online() }; }
  /** Who can be chatted with: active people (name, role) and who is online now. Respects the "staff may message staff" switch (staff then only see management). */
  async function people(p) {
    const [list, roles, st] = await Promise.all([users.listUsers(), users.listRoles(), settings()]); const roleOf = new Map(roles.map((r) => [r.id, r]));
    const onlineIds = new Set(online());
    const shared=new Set((await store.listConversationsFor(p.userId)).flatMap(c=>c.members.map(m=>m.userId)))
    const memberPhotos=Object.fromEntries(list.filter(u=>shared.has(u.id)&&u.avatar&&u.isActive).map(u=>[u.id,u.avatar]));
    return { memberPhotos,people: list.filter((u) => u.isActive && u.id !== p.userId).filter((u) => st.staffDirectMessages || isMgr(p) || (roleOf.get(u.roleId) && (roleOf.get(u.roleId).isOwner || (roleOf.get(u.roleId).capabilities || []).includes(MANAGE))))
      .map((u) => ({ id: u.id, avatar:memberPhotos[u.id]?undefined:u.avatar, name: u.displayName||u.fullName, role: (roleOf.get(u.roleId) || {}).name || '', online: onlineIds.has(u.id) })).sort((a, b) => a.name.localeCompare(b.name)) };
  }

  async function profile(p,b){
    if(b){
      const displayName=String(b.displayName||'').trim(),avatar=b.avatar||null;
      if(!displayName||displayName.length>80)bad('Enter a name up to 80 characters.');
      if(avatar && (typeof avatar!=='string'||avatar.length>48000||!/^data:image\/jpeg;base64,\/9j\/[A-Za-z0-9+/]+=*$/.test(avatar)))bad('Choose a smaller JPEG photo.');
      await users.updateUser(p.userId,{displayName,avatar,email:String(b.email||'').trim().slice(0,200),phone:String(b.phone||'').trim().slice(0,40)});
      await audit('profile.updated',p.userId,{});
      push(online(),{kind:'chat.conversation',profileChanged:true});
    }
    const u=await activeUser(p.userId);
    return {displayName:u.displayName||u.fullName,email:u.email||'',phone:u.phone||'',avatar:u.avatar||null};
  }
  async function hide(p,{ids,messageId}){
    if(!Array.isArray(ids)||!ids.length||ids.length>5000)bad('Select conversations.');
    const targets=ids.map(id=>uuid(id,'conversation'));
    if(messageId!==undefined&&!messageId)bad('Select a message.');
    await store.hide(p.userId,targets,messageId===undefined?null:uuid(messageId,'message'));
    push([p.userId],{kind:'chat.conversation',cleared:targets});
    return {ok:true};
  }
  async function removeGroup(p,{id}){
    if(!isMgr(p))forbid();
    const {c}=await conv(p,id,{allowManagerGroup:true});
    if(c.kind!=='group')bad('Only a group can be removed.');
    await audit('chat.group_removed',p.userId,{conversationId:c.id});
    await store.removeGroup(c.id);
    push(c.members.map(m=>m.userId),{kind:'chat.conversation',cleared:[c.id]});
    return {ok:true};
  }
  return { profile,hide,removeGroup,listConversations, openDirect, createGroup, updateGroup, changeMembers, send, listMessages, edit, history, delete: del, pin, forward, markRead, markDelivered, markUnread, sync, search, report, adminGroups, adminRead, reports, resolveReport, getSettings, setSettings, runRetention, onlineList, people, ChatError };
}
module.exports = { createChatService, ChatError };
