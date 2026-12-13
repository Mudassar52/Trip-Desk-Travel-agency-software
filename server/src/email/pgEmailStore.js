/** PostgreSQL email store (same behaviour as memoryEmailStore.js). Parameterised queries only. */
const iso = (v) => (v ? new Date(v).toISOString() : null); const num = (v) => (v === null || v === undefined ? v : Number(v)); const J = (v) => JSON.stringify(v === undefined ? null : v);
function createPgEmailStore(pool) {
  const q = (t, p) => pool.query(t, p);
  const acc = (r) => r && ({ id: r.id, provider: r.provider, label: r.label, email: r.email, senderName: r.sender_name, status: r.status, scopes: r.scopes, inboxEnabled: r.inbox_enabled, refreshTokenEnc: r.refresh_token_enc, smtp: r.smtp, isDefault: r.is_default, connectedBy: r.connected_by, lastError: r.last_error, lastErrorAt: iso(r.last_error_at), createdAt: iso(r.created_at), updatedAt: iso(r.updated_at) });
  const msg = (r) => r && ({ seq: num(r.seq), id: r.id, accountId: r.account_id, fromEmail: r.from_email, to: r.to_emails, cc: r.cc_emails, bcc: r.bcc_emails, subject: r.subject, bodyHtml: r.body_html, bodyText: r.body_text, category: r.category, source: r.source, status: r.status, retryCount: r.retry_count, nextRetryAt: iso(r.next_retry_at), errorCode: r.error_code, errorMessage: r.error_message, providerMessageId: r.provider_message_id, resendOfId: r.resend_of_id, relatedCustomer: r.related_customer, relatedBooking: r.related_booking, relatedInvoice: r.related_invoice, attachments: r.attachments, clientEmailId: r.client_email_id, createdBy: r.created_by, createdAt: iso(r.created_at), sentAt: iso(r.sent_at), updatedAt: iso(r.updated_at) });
  const tpl = (r) => r && ({ id: r.id, name: r.name, category: r.category, subject: r.subject, bodyHtml: r.body_html, isEnabled: r.is_enabled, createdBy: r.created_by, updatedAt: iso(r.updated_at) });
  const inb = (r) => ({ seq: num(r.seq), accountId: r.account_id, providerId: r.provider_id, threadId: r.thread_id, fromName: r.from_name, fromEmail: r.from_email, to: r.to_emails, subject: r.subject, snippet: r.snippet, bodyText: r.body_text, attachments: r.attachments, receivedAt: iso(r.received_at), isRead: r.is_read });
  function setClause(map, patch, p) { const sets = []; for (const [k, col] of Object.entries(map)) if (k in patch) { p.push(['to', 'cc', 'bcc', 'scopes', 'smtp', 'attachments'].includes(k) ? J(patch[k]) : patch[k]); sets.push(`${col} = $${p.length}`); } return sets; }
  const AMAP = { label: 'label', email: 'email', senderName: 'sender_name', status: 'status', scopes: 'scopes', inboxEnabled: 'inbox_enabled', refreshTokenEnc: 'refresh_token_enc', smtp: 'smtp', isDefault: 'is_default', lastError: 'last_error', lastErrorAt: 'last_error_at' };
  const MMAP = { status: 'status', retryCount: 'retry_count', nextRetryAt: 'next_retry_at', errorCode: 'error_code', errorMessage: 'error_message', providerMessageId: 'provider_message_id', sentAt: 'sent_at', bodyHtml: 'body_html', bodyText: 'body_text', attachments: 'attachments' };
  return {
    kind: 'postgres',
    async createAccount(a) { const r = await q(`INSERT INTO email_accounts (id, provider, label, email, sender_name, status, scopes, inbox_enabled, refresh_token_enc, smtp, is_default, connected_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING *`,
      [a.id, a.provider, a.label, a.email, a.senderName || null, a.status || 'connected', J(a.scopes || []), !!a.inboxEnabled, a.refreshTokenEnc || null, a.smtp ? J(a.smtp) : null, !!a.isDefault, a.connectedBy]); return acc(r.rows[0]); },
    async getAccount(id) { return acc((await q('SELECT * FROM email_accounts WHERE id = $1', [id])).rows[0]) || undefined; },
    async listAccounts() { return (await q('SELECT * FROM email_accounts ORDER BY created_at, id')).rows.map(acc); },
    async updateAccount(id, patch) { const p = [id]; const sets = setClause(AMAP, patch, p); sets.push('updated_at = now()'); return acc((await q(`UPDATE email_accounts SET ${sets.join(', ')} WHERE id = $1 RETURNING *`, p)).rows[0]); },
    async createState(s) { await q('INSERT INTO email_oauth_states (id, user_id, provider, account_id, verifier, scopes, expires_at) VALUES ($1,$2,$3,$4,$5,$6,$7)', [s.id, s.userId, s.provider, s.accountId || null, s.verifier, J(s.scopes), s.expiresAt]); },
    async consumeState(id, nowIso) { const r = (await q('UPDATE email_oauth_states SET used_at = $2 WHERE id = $1 AND used_at IS NULL AND expires_at > $2 RETURNING *', [id, nowIso])).rows[0]; return r ? { id: r.id, userId: r.user_id, provider: r.provider, accountId: r.account_id, verifier: r.verifier, scopes: r.scopes, expiresAt: iso(r.expires_at), usedAt: iso(r.used_at) } : null; },
    async insertMessage(m) {
      const r = await q(`INSERT INTO email_messages (id, account_id, from_email, to_emails, cc_emails, bcc_emails, subject, body_html, body_text, category, source, status, resend_of_id, related_customer, related_booking, related_invoice, attachments, client_email_id, created_by)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19) ON CONFLICT (created_by, client_email_id) DO NOTHING RETURNING *`,
      [m.id, m.accountId, m.fromEmail, J(m.to), J(m.cc || []), J(m.bcc || []), m.subject, m.bodyHtml || null, m.bodyText || null, m.category || null, m.source || 'manual', m.status, m.resendOfId || null, m.relatedCustomer || null, m.relatedBooking || null, m.relatedInvoice || null, J(m.attachments || []), m.clientEmailId, m.createdBy]);
      if (r.rowCount) return { message: msg(r.rows[0]), duplicate: false };
      return { message: msg((await q('SELECT * FROM email_messages WHERE created_by = $1 AND client_email_id = $2', [m.createdBy, m.clientEmailId])).rows[0]), duplicate: true };
    },
    async getMessage(id) { return msg((await q('SELECT * FROM email_messages WHERE id = $1', [id])).rows[0]) || undefined; },
    async updateMessage(id, patch) { const p = [id]; const sets = setClause(MMAP, patch, p); sets.push('updated_at = now()'); return msg((await q(`UPDATE email_messages SET ${sets.join(', ')} WHERE id = $1 RETURNING *`, p)).rows[0]); },
    async claim(id, from) { return msg((await q("UPDATE email_messages SET status = 'Sending', updated_at = now() WHERE id = $1 AND status = ANY($2::text[]) RETURNING *", [id, from])).rows[0]) || null; },
    async listMessages(f = {}) {
      const l = Math.min(Math.max(f.limit || 50, 1), 200); const p = []; const w = []; const a = (sql, v) => { p.push(v); w.push(sql.replace('?', `$${p.length}`)); };
      if (f.status) a('status = ?', f.status); if (f.relatedCustomer) a('related_customer = ?', f.relatedCustomer); if (f.relatedBooking) a('related_booking = ?', f.relatedBooking); if (f.relatedInvoice) a('related_invoice = ?', f.relatedInvoice);
      if (f.from) a('created_at >= ?', f.from); if (f.to) a('created_at < ?', f.to); if (f.createdBy) a('created_by = ?', f.createdBy); if (f.before) a('seq < ?', f.before);
      if (f.q) { p.push(`%${String(f.q).replace(/[\\%_]/g, (c) => `\\${c}`)}%`); w.push(`(subject ILIKE $${p.length} ESCAPE '\\' OR to_emails::text ILIKE $${p.length} ESCAPE '\\')`); }
      p.push(l + 1); const rows = (await q(`SELECT * FROM email_messages ${w.length ? 'WHERE ' + w.join(' AND ') : ''} ORDER BY seq DESC LIMIT $${p.length}`, p)).rows.map(msg);
      const page = rows.slice(0, l); return { messages: page, nextBefore: rows.length > l ? page[page.length - 1].seq : null };
    },
    async staleSending(beforeIso) { return (await q("SELECT * FROM email_messages WHERE status = 'Sending' AND updated_at < $1 ORDER BY seq", [beforeIso])).rows.map(msg); },
    async claimStale(id, beforeIso) { return msg((await q("UPDATE email_messages SET updated_at = now() WHERE id = $1 AND status = 'Sending' AND updated_at < $2 RETURNING *", [id, beforeIso])).rows[0]) || null; },
    async dueForRetry(nowIso, limit = 20) { return (await q("SELECT * FROM email_messages WHERE status = 'Failed' AND next_retry_at IS NOT NULL AND next_retry_at <= $1 ORDER BY seq LIMIT $2", [nowIso, limit])).rows.map(msg); },
    async addLog(messageId, level, event, detail) { await q('INSERT INTO email_logs (message_id, level, event, detail) VALUES ($1,$2,$3,$4)', [messageId, level, event, detail || null]); },
    async listLogs(messageId) { return (await q('SELECT * FROM email_logs WHERE message_id = $1 ORDER BY id', [messageId])).rows.map((r) => ({ messageId: r.message_id, level: r.level, event: r.event, detail: r.detail, createdAt: iso(r.created_at) })); },
    async saveTemplate(t) { return tpl((await q(`INSERT INTO email_templates (id, name, category, subject, body_html, is_enabled, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7)
      ON CONFLICT (id) DO UPDATE SET name = $2, category = $3, subject = $4, body_html = $5, is_enabled = $6, updated_at = now() RETURNING *`, [t.id, t.name, t.category, t.subject, t.bodyHtml, t.isEnabled !== false, t.createdBy])).rows[0]); },
    async getTemplate(id) { return tpl((await q('SELECT * FROM email_templates WHERE id = $1', [id])).rows[0]) || undefined; },
    async listTemplates() { return (await q('SELECT * FROM email_templates ORDER BY name, id')).rows.map(tpl); },
    async deleteTemplate(id) { return (await q('DELETE FROM email_templates WHERE id = $1', [id])).rowCount > 0; },
    async upsertInbox(accountId, rows) { let inserted = 0; for (const r of rows) { inserted += (await q(`INSERT INTO email_inbox (account_id, provider_id, thread_id, from_name, from_email, to_emails, subject, snippet, body_text, attachments, received_at, is_read) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) ON CONFLICT (account_id, provider_id) DO NOTHING`,
      [accountId, r.providerId, r.threadId || null, r.fromName || null, r.fromEmail || null, r.to || null, r.subject || null, r.snippet || null, r.bodyText || null, J(r.attachments || []), r.receivedAt, !!r.isRead])).rowCount; } return { inserted }; },
    async listInbox(accountId, { limit = 50, before } = {}) { const l = Math.min(Math.max(limit, 1), 200); const p = [accountId, l]; let w = ''; if (before) { p.push(before); w = ' AND seq < $3'; } return { messages: (await q(`SELECT * FROM email_inbox WHERE account_id = $1${w} ORDER BY received_at DESC, seq DESC LIMIT $2`, p)).rows.map(inb) }; }
  };
}
module.exports = { createPgEmailStore };
