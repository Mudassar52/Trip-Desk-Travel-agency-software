const { getDb } = require('../../src/database/db');
const repo = require('./emailRepository');
const provider = require('./emailProviderService');
const control = require('./emailAutomationControlService');
const notifications = require('./notificationService');
const clock = require('./emailClock');

/**
 * Persistent email queue (Email project, Phase 4). Jobs are rows in SQLite: they survive app restarts, Windows shutdowns and offline periods.
 * tick() is called by the scheduler in the main process; it is async and never blocks the window.
 *
 * Before EVERY send the job re-reads the latest records (event still valid?) and the latest automation switches (still allowed?).
 * Retry rules: connectivity failures wait and try again without using up attempts (until the job expires after 24 h); other temporary
 * failures use a back-off and a configurable maximum (default 5); permanent failures (bad password, invalid address, missing attachment) fail at once.
 * A "Delivery Unknown" result is never retried automatically.
 */
const EXPIRY_HOURS = 24;
const BACKOFF_MIN = [1, 5, 15, 60, 180];
const MAX_PER_TICK = 10;
const CONNECTIVITY = new Set(['NO_INTERNET', 'SMTP_CONNECTION']);
const TEMPORARY = new Set(['PROVIDER_TEMPORARY']);

const automation = () => require('./emailAutomationService');   // lazy: automation requires this file

function enqueue(messageId) {
  const now = clock.now();
  getDb().prepare("INSERT OR IGNORE INTO email_queue (message_id, status, next_attempt_at, expires_at) VALUES (?, 'queued', ?, ?)").run(messageId, clock.sqlTime(now), clock.sqlTime(now + EXPIRY_HOURS * 3600000));
  repo.log(messageId, 'queued', 'Added to the send queue');
}
const setJob = (id, status, extra = {}) => getDb().prepare("UPDATE email_queue SET status=?, attempts = COALESCE(?, attempts), next_attempt_at = COALESCE(?, next_attempt_at), last_error=?, updated_at=datetime('now') WHERE id=?")
  .run(status, extra.attempts ?? null, extra.next ?? null, extra.error || null, id);

/** Failure alert: an ERP notification (once per email) that the person sees in the bell, plus the Failed status on the Sent page. */
function alertFailure(messageId) {
  const m = repo.getMessage(messageId); if (!m) return;
  if (getDb().prepare("SELECT 1 FROM notifications WHERE notif_type = 'EmailFailed' AND record_type = 'email_messages' AND record_id = ? AND is_read = 0").get(messageId)) return;
  notifications.create({ notif_type: 'EmailFailed', title: 'Email failed to send', message: `"${m.subject || '(no subject)'}" to ${m.to_emails || '?'}: ${m.error_message || m.error_code || 'unknown error'}. Open Sent Emails to retry.`, record_type: 'email_messages', record_id: messageId });
}

function cancel(job, m, code, reason) {
  getDb().prepare("UPDATE email_messages SET status='Cancelled', error_code=?, error_message=?, updated_at=datetime('now') WHERE id=? AND status IN ('Queued','Failed','Pending Approval')").run(code, reason, m.id);
  repo.log(m.id, 'cancelled', reason, 'warning'); setJob(job.id, 'cancelled', { error: reason });
  if (m.event_id) { const ev = automation().eventForMessage(m.id); if (ev) automation().markEvent(ev.event_id, 'skipped', reason); }
}

async function tick(nowMs = clock.now()) {
  const state = control.getState();
  if (state.paused || !state.master) return { ran: false, reason: state.paused ? 'paused' : 'master off', sent: 0 };   // nothing leaves automatically while off/paused; jobs wait
  const db = getDb(); const out = { ran: true, sent: 0, failed: 0, held: 0, cancelled: 0, retried: 0 };
  const jobs = db.prepare("SELECT * FROM email_queue WHERE status = 'queued' AND next_attempt_at <= ? ORDER BY id LIMIT ?").all(clock.sqlTime(nowMs), MAX_PER_TICK);
  for (const job of jobs) {
    const m = repo.getMessage(job.message_id);
    if (!m || !['Queued', 'Failed'].includes(m.status)) { setJob(job.id, 'done'); continue; }
    // expired: waited too long (e.g. offline for a day) -> stop, tell the person
    if (job.expires_at <= clock.sqlTime(nowMs)) {
      repo.markFailed(m.id, { code: 'EXPIRED', message: 'The email waited more than 24 hours in the queue and was not sent.', countAttempt: false }); setJob(job.id, 'failed', { error: 'expired' }); alertFailure(m.id); out.failed++; continue;
    }
    // 1. is the triggering event still true? (re-read the latest records)
    if (m.automation_rule) {
      const ev = automation().eventForMessage(m.id);
      const v = ev ? automation().validateEvent(m.automation_rule, ev.ctx, nowMs) : { valid: true };
      if (!v.valid) { cancel(job, m, 'EVENT_INVALID', v.reason); out.cancelled++; continue; }
      // 2. are the switches still ON for this rule? A lower ON never overrides a higher OFF: hold the job; if the mode is no longer automatic, hand it to a human.
      const d = control.decide(m.automation_rule, {});
      if (!d.allowed) { out.held++; continue; }
      if (d.action === 'approval') {
        db.prepare("UPDATE email_messages SET status='Pending Approval', approval_status='Pending', updated_at=datetime('now') WHERE id=? AND status IN ('Queued','Failed')").run(m.id);
        repo.log(m.id, 'status_change', 'Mode no longer automatic: moved to Pending Approval'); setJob(job.id, 'cancelled', { error: 'moved to approval' }); continue;
      }
    }
    const res = await provider.sendStoredMessage(m.id, { retry: m.status === 'Failed' });
    const after = repo.getMessage(m.id);
    if (after.status === 'Sent' || after.status === 'Delivery Unknown') { setJob(job.id, 'done'); if (after.status === 'Sent') out.sent++; else alertFailure(m.id); continue; }
    if (after.status !== 'Failed') { setJob(job.id, 'done'); continue; }
    const code = after.error_code;
    if (CONNECTIVITY.has(code)) { setJob(job.id, 'queued', { next: clock.sqlTime(nowMs + 2 * 60000), error: code }); out.retried++; continue; }   // wait for the connection to come back
    const attempts = job.attempts + 1; const limit = require('./emailAutomationService').maxRetries();
    if (TEMPORARY.has(code) && attempts < limit) {
      const wait = BACKOFF_MIN[Math.min(attempts - 1, BACKOFF_MIN.length - 1)];
      setJob(job.id, 'queued', { attempts, next: clock.sqlTime(nowMs + wait * 60000), error: code }); out.retried++; continue;
    }
    setJob(job.id, 'failed', { attempts, error: code }); alertFailure(m.id); out.failed++;
  }
  return out;
}

const stats = () => getDb().prepare("SELECT status, COUNT(*) AS n FROM email_queue GROUP BY status").all().reduce((a, r) => ({ ...a, [r.status]: r.n }), {});

module.exports = { enqueue, tick, alertFailure, stats, EXPIRY_HOURS };
