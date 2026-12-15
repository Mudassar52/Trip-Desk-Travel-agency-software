/** In-memory activity + notification store (tests, and the reference for pgActivityStore.js; both run the same contract tests). */
function createMemoryActivityStore({ now = () => Date.now() } = {}) {
  const log = []; const notes = []; let seq = 0; let nseq = 0;
  const clone = (o) => (o === undefined ? o : JSON.parse(JSON.stringify(o)));
  const within = (e, f) => (!f.userId || e.userId === f.userId) && (!f.module || e.module === f.module) && (!f.action || e.action === f.action)
    && (f.success === undefined || e.success === f.success) && (!f.from || e.occurredAt >= f.from) && (!f.to || e.occurredAt < f.to);
  return {
    kind: 'memory',
    async appendEvents(events) {
      let inserted = 0; const duplicates = [];
      for (const e of events) {
        if (log.some((x) => x.id === e.id)) { duplicates.push(e.id); continue; }
        seq += 1; log.push({ ...clone(e), seq, syncStatus: 'synced', recordedAt: new Date(now()).toISOString() }); inserted += 1;
      }
      return { inserted, duplicates };
    },
    async listEvents(f = {}) {
      const limit = Math.min(Math.max(f.limit || 50, 1), 200);
      const rows = log.filter((e) => within(e, f) && (!f.before || e.seq < f.before)).sort((a, b) => b.seq - a.seq).slice(f.offset||0,(f.offset||0)+limit+1);
      const more = rows.length > limit; const page = rows.slice(0, limit).map(clone);
      return { events: page, nextBefore: more ? page[page.length - 1].seq : null };
    },
    async summary(f = {}) {
      const rows = log.filter((e) => within(e, f)); const by = (k) => { const m = new Map(); for (const r of rows) m.set(r[k], (m.get(r[k]) || 0) + 1); return m; };
      const users = new Map(); for (const r of rows) { const u = users.get(r.userId) || { userId: r.userId, userName: r.userName, count: 0, failed: 0 }; u.count += 1; if (!r.success) u.failed += 1; users.set(r.userId, u); }
      return { total: rows.length, failed: rows.filter((r) => !r.success).length, offlineOrigin: rows.filter((r) => r.origin === 'offline').length,
        byUser: [...users.values()].sort((a, b) => b.count - a.count), byModule: [...by('module')].map(([module, count]) => ({ module, count })).sort((a, b) => b.count - a.count), byAction: [...by('action')].map(([action, count]) => ({ action, count })).sort((a, b) => b.count - a.count) };
    },
    async pruneBefore(iso) { const keep = log.filter((e) => e.occurredAt >= iso); const n = log.length - keep.length; log.length = 0; log.push(...keep); return n; },
    _tamper(i, patch) { Object.assign(log[i], patch); },   // test hook only: PostgreSQL refuses this at database level
    // ---- notifications
    async addNotification(n) {
      if (n.dedupeKey && notes.some((x) => x.userId === n.userId && x.dedupeKey === n.dedupeKey)) return false;
      nseq += 1; notes.push({ seq: nseq, id: n.id, userId: n.userId, type: n.type, title: n.title, body: n.body || '', ref: clone(n.ref) || null, dedupeKey: n.dedupeKey || null, createdAt: n.createdAt, readAt: null }); return true;
    },
    async listNotifications(userId, { omitChat=false, unreadOnly = false, limit = 50, before } = {}) {
      const l = Math.min(Math.max(limit, 1), 200);
      const rows = notes.filter((n) => n.userId === userId && (!omitChat||!['chat_message','chat_report'].includes(n.type)) && (!unreadOnly || !n.readAt) && (!before || n.seq < before)).sort((a, b) => b.seq - a.seq).slice(0, l + 1);
      const more = rows.length > l; const page = rows.slice(0, l).map(clone); return { notifications: page, nextBefore: more ? page[page.length - 1].seq : null };
    },
    async unreadCount(userId,omitChat=false) { return notes.filter((n) => n.userId === userId && (!omitChat||!['chat_message','chat_report'].includes(n.type)) && !n.readAt).length; },
    async markRead(userId, ids, iso) { let c = 0; for (const n of notes) if (n.userId === userId && !n.readAt && ids.includes(n.id)) { n.readAt = iso; c += 1; } return c; },
    async markReadWhere(userId, { type, refModule, refId }, iso) { let c = 0; for (const n of notes) if (n.userId === userId && !n.readAt && n.type === type && n.ref && n.ref.module === refModule && n.ref.id === refId) { n.readAt = iso; c += 1; } return c; },
    async markAllRead(userId, iso) { let c = 0; for (const n of notes) if (n.userId === userId && !n.readAt) { n.readAt = iso; c += 1; } return c; }
  };
}
module.exports = { createMemoryActivityStore };
