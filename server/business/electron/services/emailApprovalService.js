const { getDb } = require('../../src/database/db');
const repo = require('./emailRepository');
const provider = require('./emailProviderService');
const control = require('./emailAutomationControlService');
const automation = require('./emailAutomationService');
const queue = require('./emailQueueService');
const ai = require('./emailAiService');
const prefs = require('./emailPreferenceService');
const attachmentService = require('./emailAttachmentService');
const { parseAddressList, safeHeader, sanitizeHtml, htmlToText } = require('./emailValidation');

/**
 * Approval centre (Email project, Phase 4). A pending email is an email_messages row with status 'Pending Approval'.
 * Nothing leaves from here unless a person approves it; rejected and unapproved emails are never sent. Approving re-reads the latest records first.
 */
const audit = (userId, action, id, desc) => getDb().prepare('INSERT INTO audit_logs (user_id, action, record_type, record_id, description) VALUES (?, ?, ?, ?, ?)').run(userId || null, action, 'email_message', id, desc);
const pendingRow = (id) => { const m = repo.getMessage(id); if (!m) throw new Error('Email not found.'); if (m.status !== 'Pending Approval') throw new Error(`This email is ${m.status}, not waiting for approval.`); return m; };

function list({ search = '', page = 1, pageSize = 25 } = {}) {
  const params = {}; let w = "m.status = 'Pending Approval'";
  if (search && String(search).trim()) { w += ' AND (m.to_emails LIKE @q OR m.subject LIKE @q OR c.full_name LIKE @q)'; params.q = `%${String(search).trim().replace(/[%_]/g, '')}%`; }
  const from = 'FROM email_messages m LEFT JOIN customers c ON c.id = m.related_customer_id LEFT JOIN bookings b ON b.id = m.related_booking_id';
  const total = getDb().prepare(`SELECT COUNT(*) n ${from} WHERE ${w}`).get(params).n;
  const size = Math.min(100, Math.max(1, Number(pageSize) || 25));
  const rows = getDb().prepare(`SELECT m.id, m.to_emails, m.subject, m.category, m.automation_rule, m.ai_generated, m.created_at, m.related_customer_id, m.related_booking_id, c.full_name AS customer_name, b.booking_code ${from} WHERE ${w} ORDER BY m.id DESC LIMIT @limit OFFSET @offset`)
    .all({ ...params, limit: size, offset: (Math.max(1, Number(page) || 1) - 1) * size });
  return { rows, total, page: Math.max(1, Number(page) || 1), pageSize: size };
}
const count = () => getDb().prepare("SELECT COUNT(*) n FROM email_messages WHERE status = 'Pending Approval'").get().n;

/** The EXACT html that would be sent (the same sanitiser the sender uses), so what the owner approves is what goes out. */
function get(id) {
  const m = repo.getMessage(id); if (!m) throw new Error('Email not found.');
  return { ...m, attachments: attachmentService.list(id), final_html: sanitizeHtml(m.body_html || ''), still_valid: m.automation_rule ? stillValid(m) : { valid: true } };
}
function stillValid(m) { const ev = automation.eventForMessage(m.id); return ev ? automation.validateEvent(m.automation_rule, ev.ctx) : { valid: true }; }

function update(id, p = {}) {
  const m = pendingRow(id);
  const to = parseAddressList(p.to !== undefined ? p.to : m.to_emails);
  if (to.invalid.length) throw new Error(`These addresses are not valid: ${to.invalid.join(', ')}`);
  const subject = safeHeader(p.subject !== undefined ? p.subject : m.subject, 'Subject');
  const html = sanitizeHtml(p.body_html !== undefined ? p.body_html : m.body_html);
  getDb().prepare("UPDATE email_messages SET to_emails=?, subject=?, body_html=?, body_text=?, updated_at=datetime('now') WHERE id=?").run(to.valid.join(', ') || null, subject, html, htmlToText(html), id);
  repo.log(id, 'edited', 'Edited by the owner before approval');
  return get(id);
}

function reject(id, reason, userId = null) {
  const m = pendingRow(id);
  getDb().prepare("UPDATE email_messages SET status='Rejected', approval_status='Rejected', error_message=?, updated_at=datetime('now') WHERE id=?").run(String(reason || '').slice(0, 300) || null, id);
  repo.log(id, 'rejected', reason || 'Rejected by the owner');
  const ev = automation.eventForMessage(id); if (ev) automation.markEvent(ev.event_id, 'skipped', 'Rejected by the owner');
  audit(userId, 'Email Rejected', id, m.subject || ''); return repo.getMessage(id);
}

/** Writes the email again from the current records (still checked against them). */
async function regenerate(id, userId = null) {
  const m = pendingRow(id); const ev = automation.eventForMessage(id);
  if (!m.automation_rule) throw new Error('Only automated emails can be regenerated.');
  const c = ev ? ev.ctx : { customerId: m.related_customer_id, bookingId: m.related_booking_id, invoiceId: m.related_invoice_id };
  const v = automation.validateEvent(m.automation_rule, c); if (!v.valid) throw new Error(`Cannot regenerate: ${v.reason}`);
  const gen = await ai.generate({ kind: m.automation_rule, customerId: c.customerId, bookingId: c.bookingId, invoiceId: c.invoiceId, leadId: c.leadId, quotationId: c.quotationId, strict: true });
  if (!gen.ok) throw new Error(gen.message);
  getDb().prepare("UPDATE email_messages SET subject=?, body_html=?, body_text=?, ai_generated=?, updated_at=datetime('now') WHERE id=?").run(gen.subject, gen.body_html, htmlToText(gen.body_html), gen.source === 'ai' ? 1 : 0, id);
  repo.log(id, 'regenerated', `Rewritten from the current records (${gen.source})`); audit(userId, 'Email Regenerated', id, m.subject || ''); return get(id);
}

/** Approve ONE email and send it now. Re-validates the event, the recipient and the customer's preferences first. */
async function approveAndSend(id, userId = null) {
  const m = pendingRow(id);
  const v = m.automation_rule ? stillValid(m) : { valid: true };
  if (!v.valid) {
    getDb().prepare("UPDATE email_messages SET status='Cancelled', approval_status='Rejected', error_code='EVENT_INVALID', error_message=?, updated_at=datetime('now') WHERE id=?").run(v.reason, id);
    const ev = automation.eventForMessage(id); if (ev) automation.markEvent(ev.event_id, 'skipped', v.reason);
    repo.log(id, 'cancelled', v.reason, 'warning');
    throw new Error(`Not sent: this email is no longer valid. ${v.reason}`);
  }
  if (m.related_customer_id && prefs.isBlocked(m.related_customer_id)) throw new Error('This customer asked not to receive automated emails.');
  const to = parseAddressList(m.to_emails); if (!to.valid.length || to.invalid.length) throw new Error('Fix the recipient address before approving.');
  getDb().prepare("UPDATE email_messages SET approval_status='Approved', status='Queued', updated_at=datetime('now') WHERE id=? AND status='Pending Approval'").run(id);
  repo.log(id, 'approved', `Approved by the owner`); audit(userId, 'Email Approved', id, m.subject || '');
  const res = await provider.sendStoredMessage(id);
  const after = repo.getMessage(id);
  if (after.status === 'Failed') queue.alertFailure(id);
  return { ok: !!res.ok, status: after.status, error: after.error_message || '', id };
}

/** Semi-automatic / automatic modes only. Every email is validated on its own; one problem never blocks the others. */
async function approveSelected(ids, userId = null) {
  if (control.getState().mode === 'manual') throw new Error('Bulk approval is not available in Manual Approval mode. Approve each email individually, or switch to Semi-Automatic.');
  const list = [...new Set((Array.isArray(ids) ? ids : []).map(Number).filter(Boolean))];
  if (!list.length) throw new Error('Select at least one email.');
  const results = [];
  for (const id of list) {
    try { const r = await approveAndSend(id, userId); results.push({ id, ok: r.ok, status: r.status, error: r.error }); }
    catch (e) { results.push({ id, ok: false, status: 'Not sent', error: e.message }); }
  }
  return { results, sent: results.filter((r) => r.ok).length, notSent: results.filter((r) => !r.ok).length };
}

module.exports = { list, count, get, update, reject, regenerate, approveAndSend, approveSelected };
