/** PostgreSQL chat store (same behaviour as memoryChatStore.js; both run tests/chatStoreContract.js). Parameterised queries only; search escapes LIKE wildcards. */
const iso = (v) => (v ? new Date(v).toISOString() : null);
const num = (v) => (v === null || v === undefined ? v : Number(v));
function createPgChatStore(pool) {
  const msgRow = (r) => r && ({ seq: num(r.seq), id: r.id, conversationId: r.conversation_id, senderId: r.sender_id, clientMsgId: r.client_msg_id, body: r.body, replyTo: r.reply_to, forwardedFrom: r.forwarded_from, ref: r.ref, attachments: r.attachments, createdAt: iso(r.created_at), editedAt: iso(r.edited_at), deletedAt: iso(r.deleted_at), deletedBy: r.deleted_by, pinnedAt: iso(r.pinned_at), pinnedBy: r.pinned_by, revSeq: num(r.rev_seq) });
  const memRow = (r) => ({ userId: r.user_id, role: r.role, joinedAt: iso(r.joined_at), lastReadSeq: num(r.last_read_seq), readSeq: num(r.read_seq), deliveredSeq: num(r.delivered_seq) });
  const convRow = (r, ms) => ({ id: r.id, kind: r.kind, name: r.name, directKey: r.direct_key, onlyAdminsPost: r.only_admins_post, retentionDays: r.retention_days, archived: r.archived, createdBy: r.created_by, createdAt: iso(r.created_at), members: ms });
  const q = (t, p) => pool.query(t, p);
  async function convsWithMembers(rows) {
    if (!rows.length) return []; const ids = rows.map((r) => r.id);
    const ms = (await q('SELECT * FROM conversation_members WHERE conversation_id = ANY($1::uuid[]) ORDER BY joined_at, user_id', [ids])).rows;
    return rows.map((r) => convRow(r, ms.filter((m) => m.conversation_id === r.id).map(memRow)));
  }
  const like = (s) => `%${String(s).replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
  return {
    kind: 'postgres',
    async removeGroup(id){await q("DELETE FROM conversations WHERE id=$1 AND kind='group'",[id])},
    async show(id,uid){await q('UPDATE conversation_members SET hidden=false WHERE conversation_id=$1 AND user_id=$2 AND hidden',[id,uid])},
    async hide(uid,ids,messageId){
      await q(`WITH targets AS (
        UPDATE conversation_members SET hidden=CASE WHEN $3::uuid IS NULL THEN true ELSE hidden END
        WHERE user_id=$1 AND conversation_id=ANY($2::uuid[]) RETURNING conversation_id)
        UPDATE chat_messages SET hidden_for=array_append(hidden_for,$1::uuid)
        WHERE conversation_id IN (SELECT conversation_id FROM targets)
          AND ($3::uuid IS NULL OR id=$3) AND NOT ($1=ANY(hidden_for))`,[uid,ids,messageId])
    },
    async createConversation({ id, kind, name = null, directKey = null, createdBy, onlyAdminsPost = false, retentionDays = null, members = [] }) {
      const c = await pool.connect();
      try {
        await c.query('BEGIN');
        const ins = await c.query('INSERT INTO conversations (id, kind, name, direct_key, only_admins_post, retention_days, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (direct_key) DO NOTHING RETURNING id', [id, kind, name, directKey, onlyAdminsPost, retentionDays, createdBy]);
        let useId = id; const created = ins.rowCount > 0;
        if (created) for (const m of members) await c.query('INSERT INTO conversation_members (conversation_id, user_id, role) VALUES ($1,$2,$3)', [id, m.userId, m.role || 'member']);
        else useId = (await c.query('SELECT id FROM conversations WHERE direct_key = $1', [directKey])).rows[0].id;
        await c.query('COMMIT');
        return { conversation: (await this.getConversation(useId)), created };
      } catch (e) { try { await c.query('ROLLBACK'); } catch (_) { /* gone */ } throw e; } finally { c.release(); }
    },
    async getConversation(id) { const r = (await q('SELECT * FROM conversations WHERE id = $1', [id])).rows; return (await convsWithMembers(r))[0]; },
    async updateConversation(id, patch) {
      const map = { name: 'name', onlyAdminsPost: 'only_admins_post', retentionDays: 'retention_days', archived: 'archived' }; const sets = []; const p = [id];
      for (const [k, col] of Object.entries(map)) if (k in patch) { p.push(patch[k]); sets.push(`${col} = $${p.length}`); }
      if (sets.length) await q(`UPDATE conversations SET ${sets.join(', ')} WHERE id = $1`, p);
    },
    async listConversationsFor(userId) { return convsWithMembers((await q('SELECT c.* FROM conversations c JOIN conversation_members m ON m.conversation_id = c.id WHERE m.user_id = $1 AND (NOT m.hidden OR EXISTS(SELECT 1 FROM chat_messages t WHERE t.conversation_id=c.id AND NOT ($1=ANY(t.hidden_for)))) ORDER BY c.created_at', [userId])).rows); },
    async listGroups() { return convsWithMembers((await q("SELECT * FROM conversations WHERE kind = 'group' ORDER BY created_at")).rows); },
    async addMember(cid, userId, role = 'member') {
      await q(`INSERT INTO conversation_members (conversation_id, user_id, role, last_read_seq, read_seq, delivered_seq)
        SELECT $1, $2, $3, coalesce(max(seq), 0), coalesce(max(seq), 0), coalesce(max(seq), 0) FROM chat_messages ON CONFLICT DO NOTHING`, [cid, userId, role]);
    },
    async removeMember(cid, userId) { await q('DELETE FROM conversation_members WHERE conversation_id = $1 AND user_id = $2', [cid, userId]); },
    async setMemberRole(cid, userId, role) { await q('UPDATE conversation_members SET role = $3 WHERE conversation_id = $1 AND user_id = $2', [cid, userId, role]); },
    async insertMessage(m) {
      const r = await q(`INSERT INTO chat_messages (id, conversation_id, sender_id, client_msg_id, body, reply_to, forwarded_from, ref, attachments) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
        ON CONFLICT (sender_id, client_msg_id) DO NOTHING RETURNING *`, [m.id, m.conversationId, m.senderId, m.clientMsgId, m.body, m.replyTo || null, m.forwardedFrom || null, m.ref ? JSON.stringify(m.ref) : null, m.attachments ? JSON.stringify(m.attachments) : null]);
      if (r.rowCount) return { message: msgRow(r.rows[0]), duplicate: false };
      return { message: msgRow((await q('SELECT * FROM chat_messages WHERE sender_id = $1 AND client_msg_id = $2', [m.senderId, m.clientMsgId])).rows[0]), duplicate: true };
    },
    async getMessage(id) { return msgRow((await q('SELECT * FROM chat_messages WHERE id = $1', [id])).rows[0]) || undefined; },
    async listMessages(cid, { viewer=null, afterSeq, beforeSeq, limit = 50 } = {}) {
      const l = Math.min(Math.max(limit, 1), 200);
      if (afterSeq) return { messages: (await q('SELECT * FROM chat_messages WHERE conversation_id = $1 AND seq > $2 AND ($4::uuid IS NULL OR NOT ($4=ANY(hidden_for))) ORDER BY seq LIMIT $3', [cid, afterSeq, l,viewer])).rows.map(msgRow), more: false };
      const p = [cid,viewer]; let w = 'conversation_id = $1 AND ($2::uuid IS NULL OR NOT ($2=ANY(hidden_for)))'; if (beforeSeq) { p.push(beforeSeq); w += ` AND seq < $${p.length}`; } p.push(l + 1);
      const rows = (await q(`SELECT * FROM chat_messages WHERE ${w} ORDER BY seq DESC LIMIT $${p.length}`, p)).rows.map(msgRow); return { messages: rows.slice(0, l).reverse(), more: rows.length > l };
    },
    async updateMessage(id, patch) {
      const map = { body: 'body', editedAt: 'edited_at', deletedAt: 'deleted_at', deletedBy: 'deleted_by', pinnedAt: 'pinned_at', pinnedBy: 'pinned_by' }; const sets = ["rev_seq = nextval('chat_rev')"]; const p = [id];
      for (const [k, col] of Object.entries(map)) if (k in patch) { p.push(patch[k]); sets.push(`${col} = $${p.length}`); }
      return msgRow((await q(`UPDATE chat_messages SET ${sets.join(', ')} WHERE id = $1 RETURNING *`, p)).rows[0]);
    },
    async addEdit(messageId, oldBody, at) { await q('INSERT INTO chat_message_edits (message_id, old_body, edited_at) VALUES ($1,$2,$3)', [messageId, oldBody, at]); },
    async listEdits(messageId) { return (await q('SELECT old_body, edited_at FROM chat_message_edits WHERE message_id = $1 ORDER BY id', [messageId])).rows.map((r) => ({ messageId, oldBody: r.old_body, editedAt: iso(r.edited_at) })); },
    async syncSince(userId, since, limit = 200) {
      const rows = (await q(`SELECT m.* FROM chat_messages m JOIN conversation_members cm ON cm.conversation_id = m.conversation_id AND cm.user_id = $1 WHERE NOT ($1=ANY(m.hidden_for)) AND m.rev_seq > $2 ORDER BY m.rev_seq LIMIT $3`, [userId, since, limit + 1])).rows.map(msgRow);
      return { messages: rows.slice(0, limit), more: rows.length > limit };
    },
    async search(userId, text, { conversationId, limit = 30 } = {}) {
      const p = [userId, like(text), limit]; let w = ''; if (conversationId) { p.push(conversationId); w = ` AND m.conversation_id = $${p.length}`; }
      return (await q(`SELECT m.* FROM chat_messages m JOIN conversation_members cm ON cm.conversation_id = m.conversation_id AND cm.user_id = $1 WHERE NOT ($1=ANY(m.hidden_for)) AND m.deleted_at IS NULL AND m.body ILIKE $2 ESCAPE '\\'${w} ORDER BY m.seq DESC LIMIT $3`, p)).rows.map(msgRow);
    },
    async setRead(cid, userId, upTo) { await q('UPDATE conversation_members SET last_read_seq = $3, read_seq = GREATEST(read_seq, $3), delivered_seq = GREATEST(delivered_seq, $3) WHERE conversation_id = $1 AND user_id = $2', [cid, userId, upTo]); },
    async setUnreadMarker(cid, userId, v) { await q('UPDATE conversation_members SET last_read_seq = GREATEST(0, $3) WHERE conversation_id = $1 AND user_id = $2', [cid, userId, v]); },
    async setDelivered(cid, userId, upTo) { await q('UPDATE conversation_members SET delivered_seq = GREATEST(delivered_seq, $3) WHERE conversation_id = $1 AND user_id = $2', [cid, userId, upTo]); },
    async unreadCounts(userId) {
      const rows = (await q(`SELECT cm.conversation_id, count(m.seq) AS n FROM conversation_members cm LEFT JOIN chat_messages m ON m.conversation_id = cm.conversation_id AND m.seq > cm.last_read_seq AND m.sender_id <> cm.user_id AND m.deleted_at IS NULL AND NOT ($1=ANY(m.hidden_for)) WHERE cm.user_id = $1 GROUP BY cm.conversation_id`, [userId])).rows;
      return Object.fromEntries(rows.map((r) => [r.conversation_id, num(r.n)]));
    },
    async lastMessages(cids,uid=null) { if (!cids.length) return {}; const rows = (await q('SELECT DISTINCT ON (conversation_id) * FROM chat_messages WHERE conversation_id = ANY($1::uuid[]) AND ($2::uuid IS NULL OR NOT ($2=ANY(hidden_for))) ORDER BY conversation_id, seq DESC', [cids,uid])).rows.map(msgRow); return Object.fromEntries(rows.map((m) => [m.conversationId, m])); },
    async pinned(cid,uid=null) { return (await q('SELECT * FROM chat_messages WHERE conversation_id = $1 AND pinned_at IS NOT NULL AND deleted_at IS NULL AND ($2::uuid IS NULL OR NOT ($2=ANY(hidden_for))) ORDER BY pinned_at', [cid,uid])).rows.map(msgRow); },
    async addReport(r) { return (await q('INSERT INTO chat_reports (id, message_id, reporter_id, reason) VALUES ($1,$2,$3,$4) ON CONFLICT (message_id, reporter_id) DO NOTHING', [r.id, r.messageId, r.reporterId, r.reason])).rowCount > 0; },
    async listReports(status) {
      const rows = (await q(`SELECT * FROM chat_reports ${status ? 'WHERE status = $1' : ''} ORDER BY created_at, id`, status ? [status] : [])).rows;
      return rows.map((r) => ({ id: r.id, messageId: r.message_id, reporterId: r.reporter_id, reason: r.reason, status: r.status, createdAt: iso(r.created_at), resolvedBy: r.resolved_by, resolvedAt: iso(r.resolved_at), note: r.note }));
    },
    async resolveReport(id, by, note) { return (await q("UPDATE chat_reports SET status = 'resolved', resolved_by = $2, resolved_at = now(), note = $3 WHERE id = $1 AND status = 'open'", [id, by, note || null])).rowCount > 0; },
    async pruneConversation(cid, beforeIso) { return (await q('DELETE FROM chat_messages WHERE conversation_id = $1 AND created_at < $2', [cid, beforeIso])).rowCount; },
    async getSettings() { const r = (await q('SELECT data FROM chat_settings WHERE id = 1')).rows[0]; return r ? r.data : null; },
    async setSettings(d) { await q('INSERT INTO chat_settings (id, data) VALUES (1, $1) ON CONFLICT (id) DO UPDATE SET data = $1', [JSON.stringify(d)]); }
  };
}
module.exports = { createPgChatStore };
