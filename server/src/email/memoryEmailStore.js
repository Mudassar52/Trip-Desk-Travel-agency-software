/** In-memory email store (tests + reference for pgEmailStore.js; both run tests/emailStoreContract.js). Times are ISO strings. */
function createMemoryEmailStore({ now = () => Date.now() } = {}) {
  const accounts = new Map(); const states = new Map(); const msgs = []; const logs = []; const templates = new Map(); const inbox = []; let seq = 0; let iseq = 0;
  const clone = (o) => (o === undefined || o === null ? o : JSON.parse(JSON.stringify(o))); const iso = () => new Date(now()).toISOString();
  return {
    kind: 'memory',
    async createAccount(a) { const row = { smtp: null, scopes: [], inboxEnabled: false, refreshTokenEnc: null, senderName: null, status: 'connected', isDefault: false, lastError: null, lastErrorAt: null, ...clone(a), createdAt: iso(), updatedAt: iso() };
      if ([...accounts.values()].some((x) => x.provider === row.provider && x.email.toLowerCase() === row.email.toLowerCase() && x.status !== 'disconnected')) throw new Error('account already exists'); accounts.set(row.id, row); return clone(row); },
    async getAccount(id) { return clone(accounts.get(id)); },
    async listAccounts() { return [...accounts.values()].sort((a, b) => a.createdAt.localeCompare(b.createdAt)).map(clone); },
    async updateAccount(id, patch) { const a = accounts.get(id); Object.assign(a, clone(patch), { updatedAt: iso() }); return clone(a); },
    async createState(s) { states.set(s.id, { ...clone(s), usedAt: null }); },
    async consumeState(id, nowIso) { const s = states.get(id); if (!s || s.usedAt || s.expiresAt <= nowIso) return null; s.usedAt = nowIso; return clone(s); },
    async insertMessage(m) {
      const dup = msgs.find((x) => x.createdBy === m.createdBy && x.clientEmailId === m.clientEmailId); if (dup) return { message: clone(dup), duplicate: true };
      seq += 1; const row = { seq, bcc: [], cc: [], bodyHtml: null, bodyText: null, category: null, source: 'manual', retryCount: 0, nextRetryAt: null, errorCode: null, errorMessage: null, providerMessageId: null, resendOfId: null, relatedCustomer: null, relatedBooking: null, relatedInvoice: null, attachments: [], ...clone(m), createdAt: iso(), sentAt: null, updatedAt: iso() };
      msgs.push(row); return { message: clone(row), duplicate: false };
    },
    async getMessage(id) { return clone(msgs.find((m) => m.id === id)); },
    async updateMessage(id, patch) { const m = msgs.find((x) => x.id === id); Object.assign(m, clone(patch), { updatedAt: iso() }); return clone(m); },
    /** Atomic: moves a message to 'Sending' only if it is currently in one of `from`. Returns the message, or null if someone else already took it. */
    async claim(id, from) { const m = msgs.find((x) => x.id === id); if (!m || !from.includes(m.status)) return null; m.status = 'Sending'; m.updatedAt = iso(); return clone(m); },
    async listMessages(f = {}) {
      const l = Math.min(Math.max(f.limit || 50, 1), 200); const q = f.q ? f.q.toLowerCase() : null;
      const rows = msgs.filter((m) => (!f.status || m.status === f.status) && (!f.relatedCustomer || m.relatedCustomer === f.relatedCustomer) && (!f.relatedBooking || m.relatedBooking === f.relatedBooking) && (!f.relatedInvoice || m.relatedInvoice === f.relatedInvoice)
        && (!f.from || m.createdAt >= f.from) && (!f.to || m.createdAt < f.to) && (!f.createdBy || m.createdBy === f.createdBy) && (!f.before || m.seq < f.before) && (!q || m.subject.toLowerCase().includes(q) || m.to.join(',').toLowerCase().includes(q))).sort((a, b) => b.seq - a.seq).slice(0, l + 1);
      const page = rows.slice(0, l).map(clone); return { messages: page, nextBefore: rows.length > l ? page[page.length - 1].seq : null };
    },
    async staleSending(beforeIso) { return msgs.filter((m) => m.status === 'Sending' && m.updatedAt < beforeIso).map(clone); },
    async claimStale(id, beforeIso) { const m = msgs.find((x) => x.id === id); if (!m || m.status !== 'Sending' || m.updatedAt >= beforeIso) return null; m.updatedAt = iso(); return clone(m); },
    async dueForRetry(nowIso, limit = 20) { return msgs.filter((m) => m.status === 'Failed' && m.nextRetryAt && m.nextRetryAt <= nowIso).sort((a, b) => a.seq - b.seq).slice(0, limit).map(clone); },
    async addLog(messageId, level, event, detail) { logs.push({ messageId, level, event, detail: detail || null, createdAt: iso() }); },
    async listLogs(messageId) { return logs.filter((l) => l.messageId === messageId).map(clone); },
    async saveTemplate(t) { const ex = templates.get(t.id); templates.set(t.id, { ...clone(ex || {}), ...clone(t), updatedAt: iso() }); return clone(templates.get(t.id)); },
    async getTemplate(id) { return clone(templates.get(id)); },
    async listTemplates() { return [...templates.values()].sort((a, b) => a.name.localeCompare(b.name)).map(clone); },
    async deleteTemplate(id) { return templates.delete(id); },
    async upsertInbox(accountId, rows) { let inserted = 0; for (const r of rows) { if (inbox.some((x) => x.accountId === accountId && x.providerId === r.providerId)) continue; iseq += 1; inbox.push({ seq: iseq, accountId, attachments: [], isRead: false, ...clone(r) }); inserted += 1; } return { inserted }; },
    async listInbox(accountId, { limit = 50, before } = {}) { const l = Math.min(Math.max(limit, 1), 200); const rows = inbox.filter((x) => x.accountId === accountId && (!before || x.seq < before)).sort((a, b) => b.receivedAt.localeCompare(a.receivedAt) || b.seq - a.seq).slice(0, l); return { messages: rows.map(clone) }; }
  };
}
module.exports = { createMemoryEmailStore };
