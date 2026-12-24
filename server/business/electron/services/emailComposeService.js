const { getDb } = require('../../src/database/db');
const repo = require('./emailRepository');
const provider = require('./emailProviderService');
const settingsService = require('./emailSettingsService');
const attachments = require('./emailAttachmentService');
const templates = require('./emailTemplateService');
const ctx = require('./emailContextService');
const queue = require('./emailQueueService');
const prefs = require('./emailPreferenceService');
const { parseAddressList, safeHeader, sanitizeHtml, htmlToText } = require('./emailValidation');

/**
 * Compose / Drafts / Sent actions (Email project, Phase 2). A draft is an email_messages row with status 'Draft'.
 * Related customer / booking / invoice are verified against the real records (and against each other) before they are stored.
 */
const audit = (userId, action, id, desc) => getDb().prepare('INSERT INTO audit_logs (user_id, action, record_type, record_id, description) VALUES (?, ?, ?, ?, ?)').run(userId || null, action, 'email_message', id, desc);

function checkRelated(p) {
  const db = getDb();
  const c = p.related_customer_id ? Number(p.related_customer_id) : null;
  const b = p.related_booking_id ? Number(p.related_booking_id) : null;
  const i = p.related_invoice_id ? Number(p.related_invoice_id) : null;
  const cust = new Set();
  if (c) { if (!db.prepare('SELECT 1 FROM customers WHERE id = ?').get(c)) throw new Error('The selected customer does not exist.'); cust.add(c); }
  if (b) { const r = db.prepare('SELECT customer_id FROM bookings WHERE id = ?').get(b); if (!r) throw new Error('The selected booking does not exist.'); cust.add(r.customer_id); }
  if (i) {
    const r = db.prepare('SELECT customer_id, booking_id FROM invoices WHERE id = ?').get(i); if (!r) throw new Error('The selected invoice does not exist.');
    cust.add(r.customer_id); if (b && r.booking_id && r.booking_id !== b) throw new Error('That invoice belongs to a different booking.');
  }
  if (cust.size > 1) throw new Error('The customer, booking and invoice selected do not belong to the same customer.');
  return { related_customer_id: c || (cust.size ? [...cust][0] : null), related_booking_id: b, related_invoice_id: i };
}

function fields(p, { strict }) {
  const to = parseAddressList(p.to); const cc = parseAddressList(p.cc); const bcc = parseAddressList(p.bcc);
  const bad = [...to.invalid, ...cc.invalid, ...bcc.invalid];
  if (bad.length) throw new Error(`These addresses are not valid: ${bad.join(', ')}`);
  const subject = safeHeader(p.subject, 'Subject');
  const html = sanitizeHtml(p.body_html || '');
  if (strict) {
    if (!to.valid.length) throw new Error('Add at least one recipient.');
    if (!subject) throw new Error('Add a subject.');
    if (!htmlToText(html)) throw new Error('The email body is empty.');
  }
  return { to_emails: to.valid.join(', ') || null, cc_emails: cc.valid.join(', ') || null, bcc_emails: bcc.valid.join(', ') || null, subject, body_html: html, body_text: htmlToText(html), ...checkRelated(p) };
}

/** Creates or updates a draft. Lenient: a draft may be incomplete, but addresses/headers that ARE typed must be valid. */
function saveDraft(p, userId = null, { strict = false } = {}) {
  const db = getDb(); const f = fields(p, { strict });
  const account = settingsService.getAccountForSending(p.account_id);
  const base = { ...f, category: p.category || 'Manual', source: 'manual', ai_generated: 0, from_email: account ? account.sender_email : null, account_id: account ? account.id : null, reply_to: account ? account.reply_to : null };
  if (p.id) {
    const cur = repo.getMessage(p.id);
    if (!cur) throw new Error('Draft not found.');
    if (cur.status !== 'Draft') throw new Error('Only a draft can be edited. A sent email can be viewed, replied to, forwarded or resent.');
    db.prepare(
      `UPDATE email_messages SET to_emails=@to_emails, cc_emails=@cc_emails, bcc_emails=@bcc_emails, subject=@subject, body_html=@body_html, body_text=@body_text, category=@category,
         related_customer_id=@related_customer_id, related_booking_id=@related_booking_id, related_invoice_id=@related_invoice_id, from_email=@from_email, account_id=@account_id,
         reply_to=@reply_to, updated_at=datetime('now') WHERE id=@id`
    ).run({ ...base, id: cur.id });
    return repo.getMessage(cur.id);
  }
  return repo.createMessage({ ...base, status: 'Draft', created_by: userId }).message;
}

function getDraftOrMessage(id) {
  const m = repo.getMessage(id);
  if (!m) throw new Error('Email not found.');
  return { ...m, attachments: attachments.list(id) };
}

function deleteDraft(id, userId = null) {
  const m = repo.getMessage(id);
  if (!m) throw new Error('Draft not found.');
  if (m.status !== 'Draft') throw new Error('Only drafts can be deleted. Sent emails are kept as a record.');
  const db = getDb();
  db.transaction(() => { db.prepare('DELETE FROM email_logs WHERE message_id = ?').run(id); db.prepare('DELETE FROM email_attachments WHERE message_id = ?').run(id); db.prepare('DELETE FROM email_messages WHERE id = ?').run(id); })();
  attachments.removeAllFiles(id);
  audit(userId, 'Email Draft Deleted', id, m.subject || '(no subject)');
  return { success: true };
}

/** Validates strictly, stores, sends. A message can only be sent from Draft; anything else is refused (no accidental second send). */
async function send(p, userId = null) {
  if (!settingsService.getAccountForSending()) throw new Error('Set up the email account first (Email Settings).');
  const d = saveDraft(p, userId, { strict: true });
  if (d.related_customer_id && prefs.isBlocked(d.related_customer_id)) throw new Error('This customer asked not to receive emails. Remove the customer link or change their preference first.');
  const res = await provider.sendStoredMessage(d.id);
  const m = repo.getMessage(d.id);
  if (m.status === 'Failed' || m.status === 'Delivery Unknown') queue.alertFailure(d.id);
  audit(userId, 'Email Sent (manual)', d.id, `${m.status}: ${m.subject}`);
  return { ok: !!res.ok, status: m.status, error: m.error_message || '', id: d.id };
}

/** Fills a template from real records and returns what the Compose screen should show. Does not save anything. */
function applyTemplate({ templateId, customerId, bookingId, invoiceId }) {
  const r = templates.render(templateId, { customerId, bookingId, invoiceId });
  return { subject: r.subject, body_html: r.body_html, missing: r.missing, to: r.to, category: r.category, related_customer_id: r.customerId, related_booking_id: r.bookingId, related_invoice_id: r.invoiceId };
}

/**
 * Resolves any {{placeholders}} the person typed or inserted in the subject/body against the real records of the selected customer / booking / invoice.
 * Returns the filled text and the placeholders the records could not fill (which block sending).
 */
function fillPlaceholders({ subject, body_html, related_customer_id, related_booking_id, related_invoice_id } = {}) {
  const c = ctx.buildContext({ customerId: related_customer_id, bookingId: related_booking_id, invoiceId: related_invoice_id });
  const s = ctx.fill(subject || '', c.values); const b = ctx.fill(body_html || '', c.values, { html: true });
  return { subject: s.text, body_html: b.text, missing: [...new Set([...s.missing, ...b.missing])], to: c.values.customer_email || '' };
}

const quote = (m) => `<br><br><blockquote style="border-left:3px solid #c9d6e4;margin:0;padding-left:12px;color:#51606f"><p>On ${m.sent_at || m.created_at} UTC, ${m.from_email || 'we'} wrote:</p>${m.body_html || ''}</blockquote>`;
/** Reply to a sent email = a follow-up to the same recipient(s). Returns draft fields; nothing is saved until the person saves/sends. */
function prepareReply(id) {
  const m = repo.getMessage(id); if (!m) throw new Error('Email not found.');
  const subject = /^re:/i.test(m.subject || '') ? m.subject : `Re: ${m.subject || ''}`;
  return { to: m.to_emails || '', cc: '', bcc: '', subject, body_html: quote(m), category: m.category === 'Test' ? 'Manual' : m.category, related_customer_id: m.related_customer_id, related_booking_id: m.related_booking_id, related_invoice_id: m.related_invoice_id };
}
/**
 * Forward = a saved DRAFT (so the original attachments can travel with it). The files are copied into the draft; any that are missing on disk are counted
 * and reported, never silently dropped. Nothing is sent until the person presses Send.
 */
function prepareForward(id, userId = null) {
  const m = repo.getMessage(id); if (!m) throw new Error('Email not found.');
  const subject = /^fwd?:/i.test(m.subject || '') ? m.subject : `Fwd: ${m.subject || ''}`;
  const account = settingsService.getAccountForSending();
  const { message } = repo.createMessage({ account_id: account ? account.id : null, from_email: account ? account.sender_email : null, reply_to: account ? account.reply_to : null, subject, body_html: quote(m), body_text: null,
    category: 'Manual', source: 'manual', status: 'Draft', related_customer_id: m.related_customer_id, related_booking_id: m.related_booking_id, related_invoice_id: m.related_invoice_id, created_by: userId });
  const had = attachments.list(id).length; attachments.copyAll(id, message.id);
  const missing = had - attachments.list(message.id).length;
  repo.log(message.id, 'forward', `Forward of email #${m.id}`);
  return { draftId: message.id, attachmentsCopied: had - missing, attachmentsMissing: missing };
}

/**
 * Manual Resend = a NEW, explicitly recorded email (resend_of_id) with the same content and attachments. Never a silent re-send of the old row.
 * A 'Delivery Unknown' original may already have been delivered, so it needs confirmed = true. A 'Failed' original should use Retry instead.
 */
async function resend(id, { confirmed = false } = {}, userId = null) {
  const o = repo.getMessage(id); if (!o) throw new Error('Email not found.');
  if (!['Sent', 'Delivery Unknown', 'Delivery Confirmed'].includes(o.status)) throw new Error(o.status === 'Failed' ? 'This email failed to send. Use Retry instead of Resend.' : `An email that is ${o.status} cannot be resent.`);
  if (o.status === 'Delivery Unknown' && !confirmed) throw Object.assign(new Error('This email may already have been delivered. Check the sent mailbox first; if you still want to send it again, confirm.'), { needsConfirmation: true });
  const account = settingsService.getAccountForSending(); if (!account) throw new Error('Set up the email account first (Email Settings).');
  const { message } = repo.createMessage({
    account_id: account.id, from_email: account.sender_email, to_emails: o.to_emails, cc_emails: o.cc_emails, bcc_emails: o.bcc_emails, reply_to: o.reply_to, subject: o.subject,
    body_html: o.body_html, body_text: o.body_text, category: o.category === 'Test' ? 'Test' : o.category, source: 'manual', related_customer_id: o.related_customer_id,
    related_booking_id: o.related_booking_id, related_invoice_id: o.related_invoice_id, status: 'Draft', resend_of_id: o.id, created_by: userId
  });
  attachments.copyAll(o.id, message.id);
  repo.log(message.id, 'resend', `Manual resend of email #${o.id}`);
  audit(userId, 'Email Resent (manual)', message.id, `Resend of #${o.id}`);
  const res = await provider.sendStoredMessage(message.id);
  const m = repo.getMessage(message.id);
  if (m.status === 'Failed') queue.alertFailure(message.id);
  return { ok: !!res.ok, status: m.status, error: m.error_message || '', id: m.id };
}

/** Retry a Failed email in place (same row, so it can never be sent twice). The recipient may be corrected first. */
async function retry(id, { to } = {}, userId = null) {
  const m = repo.getMessage(id); if (!m) throw new Error('Email not found.');
  if (m.status !== 'Failed') throw new Error('Only a failed email can be retried.');
  if (to != null && String(to).trim()) {
    const r = parseAddressList(to);
    if (!r.valid.length || r.invalid.length) throw new Error('Enter valid recipient address(es).');
    getDb().prepare("UPDATE email_messages SET to_emails=?, updated_at=datetime('now') WHERE id=? AND status='Failed'").run(r.valid.join(', '), id);
    repo.log(id, 'recipient_edited', `Recipient changed to ${r.valid.join(', ')} before retry`);
  }
  const res = await provider.sendStoredMessage(id, { retry: true });
  const after = repo.getMessage(id);
  if (after.status === 'Failed') queue.alertFailure(id);
  audit(userId, 'Email Retried', id, after.status);
  return { ok: !!res.ok, status: after.status, error: after.error_message || '', id };
}

function detail(id) {
  const m = getDraftOrMessage(id);
  return { ...m, logs: repo.listLogs(id) };
}

module.exports = { fillPlaceholders, saveDraft, getDraftOrMessage, deleteDraft, send, applyTemplate, prepareReply, prepareForward, resend, retry, detail };
