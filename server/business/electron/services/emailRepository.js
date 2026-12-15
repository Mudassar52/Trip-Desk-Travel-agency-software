const { getDb } = require('../../src/database/db');

/** Database access for email_messages / email_logs (Email project). Services use this instead of writing SQL themselves. */
const STATUSES = ['Draft', 'Pending Approval', 'Queued', 'Sending', 'Sent', 'Failed', 'Delivery Unknown', 'Delivery Confirmed', 'Rejected'];

function log(messageId, event, detail, level = 'info') {
  getDb().prepare('INSERT INTO email_logs (message_id, level, event, detail) VALUES (?, ?, ?, ?)')
    .run(messageId || null, level, event, detail == null ? null : String(detail).slice(0, 2000));
}

/**
 * Inserts a message. A non-null eventId makes it idempotent: the unique index lets the SAME event through once; a second attempt
 * returns { created: false, message: <the existing row> } instead of creating a duplicate.
 */
function createMessage(m) {
  const db = getDb();
  if (m.event_id) {
    const dup = db.prepare('SELECT * FROM email_messages WHERE event_id = ?').get(m.event_id);
    if (dup) return { created: false, message: dup };
  }
  const info = db.prepare(
    `INSERT INTO email_messages (direction, account_id, from_email, to_emails, cc_emails, bcc_emails, reply_to, subject, body_html, body_text,
       category, source, ai_generated, automation_rule, event_id, related_customer_id, related_booking_id, related_invoice_id,
       status, approval_status, resend_of_id, created_by)
     VALUES (@direction, @account_id, @from_email, @to_emails, @cc_emails, @bcc_emails, @reply_to, @subject, @body_html, @body_text,
       @category, @source, @ai_generated, @automation_rule, @event_id, @related_customer_id, @related_booking_id, @related_invoice_id,
       @status, @approval_status, @resend_of_id, @created_by)`
  ).run({
    direction: 'out', account_id: null, from_email: null, to_emails: null, cc_emails: null, bcc_emails: null, reply_to: null, subject: null,
    body_html: null, body_text: null, category: null, source: 'manual', ai_generated: 0, automation_rule: null, event_id: null,
    related_customer_id: null, related_booking_id: null, related_invoice_id: null, status: 'Draft', approval_status: 'Not Required',
    resend_of_id: null, created_by: null, ...m
  });
  const message = getMessage(info.lastInsertRowid);
  log(message.id, 'created', `${message.source} / ${message.category || 'uncategorised'}`);
  return { created: true, message };
}

const getMessage = (id) => getDb().prepare('SELECT * FROM email_messages WHERE id = ?').get(id) || null;

/**
 * Atomic claim: moves a message to 'Sending' only if it is still in one of the allowed states. Returns true for exactly ONE caller,
 * so two clicks, two timers or a retry racing a manual send can never send the same row twice.
 */
function claimForSending(id, fromStatuses) {
  const ph = fromStatuses.map(() => '?').join(',');
  const r = getDb().prepare(`UPDATE email_messages SET status='Sending', updated_at=datetime('now') WHERE id=? AND status IN (${ph})`).run(id, ...fromStatuses);
  return r.changes === 1;
}

function markSent(id, { providerMessageId, providerResponse }) {
  getDb().prepare(
    `UPDATE email_messages SET status='Sent', sent_at=datetime('now'), provider_message_id=?, provider_response=?, error_code=NULL, error_message=NULL,
       updated_at=datetime('now') WHERE id=?`
  ).run(providerMessageId || null, providerResponse ? String(providerResponse).slice(0, 1000) : null, id);
  log(id, 'sent', `Accepted by the mail server${providerMessageId ? ` (id ${providerMessageId})` : ''}. Delivery to the inbox is not confirmed.`);
}

function markFailed(id, { code, message, countAttempt = true }) {
  getDb().prepare(
    `UPDATE email_messages SET status='Failed', error_code=?, error_message=?, retry_count = retry_count + ?, updated_at=datetime('now') WHERE id=?`
  ).run(code || 'UNKNOWN', String(message || '').slice(0, 1000), countAttempt ? 1 : 0, id);
  log(id, 'failed', `${code}: ${message}`, 'error');
}

/** The server may or may not have accepted the mail (timeout after the message was handed over). Never auto-retried: a person must check first. */
function markDeliveryUnknown(id, { code, message }) {
  getDb().prepare(
    `UPDATE email_messages SET status='Delivery Unknown', error_code=?, error_message=?, retry_count = retry_count + 1, updated_at=datetime('now') WHERE id=?`
  ).run(code || 'TIMEOUT', String(message || '').slice(0, 1000), id);
  log(id, 'delivery_unknown', `${code}: ${message}`, 'warning');
}

/**
 * Restart recovery. If the app or Windows stopped while a mail was being sent, its row is stuck in 'Sending' and nobody knows whether the
 * server got it. Such rows become 'Delivery Unknown' (never auto-retried: a person must check the mailbox first) and the event is logged.
 * Called once at startup, before any sending can begin, so every 'Sending' row found really is an interrupted one.
 */
function recoverInterruptedSends() {
  const rows = getDb().prepare("SELECT id FROM email_messages WHERE status = 'Sending'").all();
  for (const r of rows) {
    getDb().prepare("UPDATE email_messages SET status='Delivery Unknown', error_code='INTERRUPTED', error_message=?, updated_at=datetime('now') WHERE id=? AND status='Sending'")
      .run('The application stopped while this email was being sent. Check the sent mailbox before sending it again.', r.id);
    log(r.id, 'delivery_unknown', 'Interrupted by an application or system stop while sending.', 'warning');
  }
  return rows.length;
}

const SENT_FOLDER = ['Sent', 'Failed', 'Delivery Unknown', 'Delivery Confirmed', 'Sending', 'Queued'];

/**
 * Lists emails for the Drafts and Sent screens. folder = 'drafts' | 'sent' | '' (all). search matches recipient, subject and customer name.
 * Dates are the UTC created_at day (the screen shows them in the configured timezone).
 */
function listMessages({ folder = '', status = '', category = '', source = '', search = '', customerId = null, bookingId = null, dateFrom = '', dateTo = '', page = 1, pageSize = 25 } = {}) {
  const where = ["m.direction = 'out'"]; const params = {};
  if (folder === 'drafts') where.push("m.status = 'Draft'");
  else if (folder === 'history') where.push("m.status <> 'Draft'");
  else if (folder === 'failed') where.push("m.status IN ('Failed','Delivery Unknown')");
  else if (folder === 'sent') where.push(`m.status IN (${SENT_FOLDER.map((x) => `'${x}'`).join(',')})`);
  if (status) { where.push('m.status = @status'); params.status = status; }
  if (category) { where.push('m.category = @category'); params.category = category; }
  if (source) { where.push('m.source = @source'); params.source = source; }
  if (customerId) { where.push('m.related_customer_id = @customerId'); params.customerId = Number(customerId); }
  if (bookingId) { where.push('m.related_booking_id = @bookingId'); params.bookingId = Number(bookingId); }
  if (dateFrom) { where.push('date(m.created_at) >= date(@dateFrom)'); params.dateFrom = dateFrom; }
  if (dateTo) { where.push('date(m.created_at) <= date(@dateTo)'); params.dateTo = dateTo; }
  if (search && String(search).trim()) { where.push("(m.to_emails LIKE @q OR m.subject LIKE @q OR c.full_name LIKE @q)"); params.q = `%${String(search).trim().replace(/[%_]/g, '')}%`; }
  const w = `WHERE ${where.join(' AND ')}`;
  const from = 'FROM email_messages m LEFT JOIN customers c ON c.id = m.related_customer_id LEFT JOIN bookings b ON b.id = m.related_booking_id';
  const total = getDb().prepare(`SELECT COUNT(*) AS c ${from} ${w}`).get(params).c;
  const size = Math.min(100, Math.max(1, Number(pageSize) || 25));
  const rows = getDb().prepare(
    `SELECT m.id, m.to_emails, m.subject, m.category, m.source, m.ai_generated, m.automation_rule, m.status, m.approval_status, m.retry_count,
            m.error_code, m.error_message, m.sent_at, m.created_at, m.updated_at, m.related_customer_id, m.related_booking_id, m.resend_of_id,
            c.full_name AS customer_name, b.booking_code,
            (SELECT COUNT(*) FROM email_attachments a WHERE a.message_id = m.id) AS attachment_count
     ${from} ${w} ORDER BY m.id DESC LIMIT @limit OFFSET @offset`
  ).all({ ...params, limit: size, offset: (Math.max(1, Number(page) || 1) - 1) * size });
  return { rows, total, page: Math.max(1, Number(page) || 1), pageSize: size };
}

const listLogs = (messageId) => getDb().prepare('SELECT * FROM email_logs WHERE message_id = ? ORDER BY id').all(messageId);

module.exports = { STATUSES, log, createMessage, getMessage, claimForSending, markSent, markFailed, markDeliveryUnknown, recoverInterruptedSends, listMessages, listLogs };
