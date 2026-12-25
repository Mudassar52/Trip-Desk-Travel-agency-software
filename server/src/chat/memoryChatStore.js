/** In-memory chat store (tests + reference for pgChatStore.js; both run tests/chatStoreContract.js). Times are ISO strings. */
function createMemoryChatStore({ now = () => Date.now() } = {}) {
  const convs = new Map(); const members = new Map(); const msgs = []; const edits = []; const reports = []; let settings = null; let seq = 0; let rev = 0;
  const clone = (o) => (o === undefined || o === null ? o : JSON.parse(JSON.stringify(o)));
  const iso = () => new Date(now()).toISOString();
  const mem = (c) => (members.get(c) || []);
  const withMembers = (c) => c && { ...clone(c), members: mem(c.id).map(clone) };
  const hidden=new Set(), cleared=new Set()
  const visible=(m,uid)=>!hidden.has(uid+':'+m.id)
  const find = (id) => msgs.find((m) => m.id === id);
  return {
    kind: 'memory',
    async show(id,uid){cleared.delete(uid+':'+id)},
    async hide(uid,ids,mid){
      for(const cid of ids)if(mem(cid).some(m=>m.userId===uid)){
        if(!mid)cleared.add(uid+':'+cid)
        for(const m of msgs)if(m.conversationId===cid&&(!mid||mid===m.id))hidden.add(uid+':'+m.id)
      }
    },
    async removeGroup(cid){
      if(convs.get(cid)?.kind!=='group')return
      members.delete(cid);convs.delete(cid)
      for(const list of [reports,edits])for(let i=list.length-1;i>=0;i--)if(find(list[i].messageId)?.conversationId===cid)list.splice(i,1)
      for(let i=msgs.length-1;i>=0;i--)if(msgs[i].conversationId===cid)msgs.splice(i,1)
    },
    async createConversation({ id, kind, name = null, directKey = null, createdBy, onlyAdminsPost = false, retentionDays = null, members: ms = [] }) {
      if (directKey) { const ex = [...convs.values()].find((c) => c.directKey === directKey); if (ex) return { conversation: withMembers(ex), created: false }; }
      const c = { id, kind, name, directKey, onlyAdminsPost, retentionDays, archived: false, createdBy, createdAt: iso() };
      convs.set(id, c); members.set(id, ms.map((m) => ({ userId: m.userId, role: m.role || 'member', joinedAt: iso(), lastReadSeq: 0, readSeq: 0, deliveredSeq: 0 })));
      return { conversation: withMembers(c), created: true };
    },
    async getConversation(id) { return withMembers(convs.get(id)); },
    async updateConversation(id, patch) { Object.assign(convs.get(id), patch); },
    async listConversationsFor(userId) { return [...convs.values()].filter((c) => mem(c.id).some((m) => m.userId === userId)&&(!cleared.has(userId+':'+c.id)||msgs.some(m=>m.conversationId===c.id&&visible(m,userId)))).map(withMembers); },
    async listGroups() { return [...convs.values()].filter((c) => c.kind === 'group').map(withMembers); },
    async addMember(cid, userId, role = 'member') { if (!mem(cid).some((m) => m.userId === userId)) members.get(cid).push({ userId, role, joinedAt: iso(), lastReadSeq: seq, readSeq: seq, deliveredSeq: seq }); },   // a new member does not see old messages as unread
    async removeMember(cid, userId) { members.set(cid, mem(cid).filter((m) => m.userId !== userId)); },
    async setMemberRole(cid, userId, role) { const m = mem(cid).find((x) => x.userId === userId); if (m) m.role = role; },
    async insertMessage(m) {
      const dup = msgs.find((x) => x.senderId === m.senderId && x.clientMsgId === m.clientMsgId); if (dup) return { message: clone(dup), duplicate: true };
      seq += 1; rev += 1; const row = { seq, id: m.id, conversationId: m.conversationId, senderId: m.senderId, clientMsgId: m.clientMsgId, body: m.body, replyTo: m.replyTo || null, forwardedFrom: m.forwardedFrom || null, ref: clone(m.ref) || null, attachments: clone(m.attachments) || null, createdAt: iso(), editedAt: null, deletedAt: null, deletedBy: null, pinnedAt: null, pinnedBy: null, revSeq: rev };
      msgs.push(row); return { message: clone(row), duplicate: false };
    },
    async getMessage(id) { return clone(find(id)); },
    async listMessages(cid, { viewer, afterSeq, beforeSeq, limit = 50 } = {}) {
      const l = Math.min(Math.max(limit, 1), 200); let rows = msgs.filter((m) => visible(m,viewer)&&m.conversationId === cid);
      if (afterSeq) { rows = rows.filter((m) => m.seq > afterSeq).sort((a, b) => a.seq - b.seq).slice(0, l); return { messages: rows.map(clone), more: false }; }
      if (beforeSeq) rows = rows.filter((m) => m.seq < beforeSeq); rows = rows.sort((a, b) => b.seq - a.seq); const more = rows.length > l;
      return { messages: rows.slice(0, l).reverse().map(clone), more };
    },
    async updateMessage(id, patch) { const m = find(id); Object.assign(m, patch); rev += 1; m.revSeq = rev; return clone(m); },
    async addEdit(messageId, oldBody, at) { edits.push({ messageId, oldBody, editedAt: at }); },
    async listEdits(messageId) { return edits.filter((e) => e.messageId === messageId).map(clone); },
    async syncSince(userId, since, limit = 200) {
      const ids = new Set([...convs.values()].filter((c) => mem(c.id).some((m) => m.userId === userId)).map((c) => c.id));
      const rows = msgs.filter((m) => visible(m,userId)&&ids.has(m.conversationId) && m.revSeq > since).sort((a, b) => a.revSeq - b.revSeq); return { messages: rows.slice(0, limit).map(clone), more: rows.length > limit };
    },
    async search(userId, q, { conversationId, limit = 30 } = {}) {
      const ids = new Set([...convs.values()].filter((c) => mem(c.id).some((m) => m.userId === userId) && (!conversationId || c.id === conversationId)).map((c) => c.id)); const needle = q.toLowerCase();
      return msgs.filter((m) => visible(m,userId)&&ids.has(m.conversationId) && !m.deletedAt && m.body.toLowerCase().includes(needle)).sort((a, b) => b.seq - a.seq).slice(0, limit).map(clone);
    },
    async setRead(cid, userId, upTo) { const m = mem(cid).find((x) => x.userId === userId); if (!m) return; m.lastReadSeq = upTo; m.readSeq = Math.max(m.readSeq, upTo); m.deliveredSeq = Math.max(m.deliveredSeq, upTo); },
    async setUnreadMarker(cid, userId, seqValue) { const m = mem(cid).find((x) => x.userId === userId); if (m) m.lastReadSeq = Math.max(0, seqValue); },
    async setDelivered(cid, userId, upTo) { const m = mem(cid).find((x) => x.userId === userId); if (m) m.deliveredSeq = Math.max(m.deliveredSeq, upTo); },
    async unreadCounts(userId) {
      const out = {}; for (const c of convs.values()) { const me = mem(c.id).find((x) => x.userId === userId); if (me) out[c.id] = msgs.filter((m) => m.conversationId === c.id && visible(m,userId)&&m.seq > me.lastReadSeq && m.senderId !== userId && !m.deletedAt).length; } return out;
    },
    async lastMessages(cids,uid) { const out = {}; for (const id of cids) { const l = msgs.filter((m) => visible(m,uid)&&m.conversationId === id).sort((a, b) => b.seq - a.seq)[0]; if (l) out[id] = clone(l); } return out; },
    async pinned(cid,uid) { return msgs.filter((m) => visible(m,uid)&& m.conversationId === cid && m.pinnedAt && !m.deletedAt).map(clone); },
    async addReport(r) { if (reports.some((x) => x.messageId === r.messageId && x.reporterId === r.reporterId)) return false; reports.push({ ...clone(r), status: 'open', createdAt: iso(), resolvedBy: null, resolvedAt: null, note: null }); return true; },
    async listReports(status) { return reports.filter((r) => !status || r.status === status).map(clone); },
    async resolveReport(id, by, note) { const r = reports.find((x) => x.id === id && x.status === 'open'); if (!r) return false; Object.assign(r, { status: 'resolved', resolvedBy: by, resolvedAt: iso(), note: note || null }); return true; },
    async pruneConversation(cid, beforeIso) { let n = 0; for (let i = msgs.length - 1; i >= 0; i--) if (msgs[i].conversationId === cid && msgs[i].createdAt < beforeIso) { msgs.splice(i, 1); n += 1; } return n; },
    async getSettings() { return clone(settings); },
    async setSettings(d) { settings = clone(d); }
  };
}
module.exports = { createMemoryChatStore };
