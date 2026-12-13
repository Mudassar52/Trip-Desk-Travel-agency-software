const { getDb } = require('../../src/database/db');
const settings = require('./emailSettingsService');
const control = require('./emailAutomationControlService');
const ai = require('./emailAiService');
const ctx = require('./emailContextService');
const repo = require('./emailRepository');
const prefs = require('./emailPreferenceService');
const queue = require('./emailQueueService');
const { isValidEmail } = require('./emailValidation');
const clock = require('./emailClock');
const pdf = require('./emailPdfService');
const attachmentService = require('./emailAttachmentService');
const tzService = require('./emailTimezoneService');

/**
 * Email automation engine (Email project, Phase 4): turns REAL ERP events into emails, through the control layer's decision.
 *
 * Why it scans instead of hooking every service: the engine reads the database on a schedule, so it changes NO existing ERP workflow, works
 * after restarts and after the app was closed, and can never be skipped by a code path that forgot to call it. Every event has a unique id
 * (database UNIQUE), so a repeated scan cannot create a second email. Records that already existed when automation was first switched on are
 * recorded as "baseline" and never emailed. Nothing is generated while the master switch is off or the emergency pause is on.
 */
const DEFAULT_INTERVALS = { payment_due: { days_before: [3, 0] }, payment_overdue: { days_after: [3, 7] }, flight_reminder: { hours_before: [24] }, hotel_reminder: { hours_before: [24] }, umrah_reminder: { days_before: [7, 3] } };
const CATEGORY_LABEL = { welcome: 'Welcome', inquiry: 'Inquiry', quotation: 'Quotation', booking_confirmation: 'Booking', invoice_created: 'Invoice', payment_confirmation: 'Payment', payment_due: 'Payment Reminder',
  payment_overdue: 'Payment Reminder', flight_reminder: 'Flight Reminder', hotel_reminder: 'Hotel Reminder', visa_update: 'Visa Update', umrah_reminder: 'Umrah Reminder' };
const UNSUBSCRIBE_NOTE = '<p style="font-size:12px;color:#6b7785">To stop receiving automated emails from us, reply to this email with the word "unsubscribe".</p>';
const MAX_NEW_PER_SCAN = 15;
const BLOCKED_RETRY_MINUTES = 30; const BLOCKED_MAX_ATTEMPTS = 5;

/* ------------------------------------------------------------ time helpers */
function tzParts(ms, tz) {
  const f = new Intl.DateTimeFormat('en-CA', { timeZone: tz, hour12: false, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' });
  const o = {}; for (const p of f.formatToParts(new Date(ms))) o[p.type] = p.value;
  return { y: +o.year, m: +o.month, d: +o.day, h: +o.hour % 24, mi: +o.minute, s: +o.second };
}
const offsetMs = (ms, tz) => { const p = tzParts(ms, tz); return Date.UTC(p.y, p.m - 1, p.d, p.h, p.mi, p.s) - Math.floor(ms / 1000) * 1000; };
/** A wall-clock time in a timezone ('2026-12-05', '14:30') -> the real UTC instant in ms (daylight saving safe). */
function zonedToUtcMs(dateStr, timeStr, tz) {
  const [y, m, d] = dateStr.split('-').map(Number); const [H, M] = String(timeStr || '00:00').split(':').map(Number);
  const guess = Date.UTC(y, m - 1, d, H || 0, M || 0);
  let utc = guess - offsetMs(guess, tz); utc = guess - offsetMs(utc, tz);
  return utc;
}
function todayStr(nowMs, tz) { const p = tzParts(nowMs, tz); return `${p.y}-${String(p.m).padStart(2, '0')}-${String(p.d).padStart(2, '0')}`; }
function addDays(dateStr, n) { const [y, m, d] = dateStr.split('-').map(Number); const t = new Date(Date.UTC(y, m - 1, d + n)); return t.toISOString().slice(0, 10); }
const dateOnly = (v) => (/^\d{4}-\d{2}-\d{2}/.test(String(v || '')) ? String(v).slice(0, 10) : null);

/* --------------------------------------------------------------- intervals */
function getIntervals() {
  let saved = {}; try { saved = JSON.parse(settings.plainGet('automation_intervals', '{}')) || {}; } catch (_) { saved = {}; }
  const out = {}; for (const k of Object.keys(DEFAULT_INTERVALS)) out[k] = { ...DEFAULT_INTERVALS[k], ...(saved[k] || {}) };
  return out;
}
function saveIntervals(p = {}, userId = null) {
  const cur = getIntervals();
  const clean = (arr, max, label) => {
    const a = (Array.isArray(arr) ? arr : String(arr).split(',')).map((x) => Number(String(x).trim())).filter((x) => String(x).length);
    if (!a.length || a.length > 4 || a.some((x) => !Number.isInteger(x) || x < 0 || x > max)) throw new Error(`${label}: enter 1 to 4 whole numbers between 0 and ${max}.`);
    return [...new Set(a)].sort((x, y) => y - x);
  };
  const next = {
    payment_due: { days_before: clean((p.payment_due || cur.payment_due).days_before, 60, 'Payment due reminder (days before)') },
    payment_overdue: { days_after: clean((p.payment_overdue || cur.payment_overdue).days_after, 90, 'Overdue reminder (days after)').sort((x, y) => x - y) },
    flight_reminder: { hours_before: clean((p.flight_reminder || cur.flight_reminder).hours_before, 240, 'Flight reminder (hours before)') },
    hotel_reminder: { hours_before: clean((p.hotel_reminder || cur.hotel_reminder).hours_before, 240, 'Hotel reminder (hours before)') },
    umrah_reminder: { days_before: clean((p.umrah_reminder || cur.umrah_reminder).days_before, 60, 'Umrah reminder (days before)') }
  };
  settings.plainSet('automation_intervals', JSON.stringify(next));
  getDb().prepare('INSERT INTO audit_logs (user_id, action, record_type, record_id, description) VALUES (?, ?, ?, ?, ?)').run(userId || null, 'Email Automation Intervals Changed', 'email_automation', null, JSON.stringify(next));
  return getIntervals();
}
const maxRetries = () => { const n = Number(settings.plainGet('email_max_retries', '5')); return Number.isInteger(n) && n >= 1 && n <= 10 ? n : 5; };
function saveMaxRetries(n, userId = null) {
  const v = Number(n); if (!Number.isInteger(v) || v < 1 || v > 10) throw new Error('Maximum retry attempts must be a whole number from 1 to 10.');
  settings.plainSet('email_max_retries', String(v));
  getDb().prepare('INSERT INTO audit_logs (user_id, action, record_type, record_id, description) VALUES (?, ?, ?, ?, ?)').run(userId || null, 'Email Retry Limit Changed', 'email_automation', null, `Maximum attempts ${v}`);
  return v;
}

/* -------------------------------------------------------------- revalidation */
/**
 * Re-reads the CURRENT records and says whether the triggering event is still true. Used before generating, before a queued send,
 * and before an owner approves: an overdue reminder never goes out after full payment, a flight reminder never for a cancelled booking.
 */
function validateEvent(rule, c = {}, nowMs = clock.now()) {
  const db = getDb(); const tz = settings.getTimezone(); const today = todayStr(nowMs, tz);
  const no = (reason) => ({ valid: false, reason });
  const booking = c.bookingId ? db.prepare('SELECT * FROM bookings WHERE id = ?').get(c.bookingId) : null;
  const bookingDead = booking && ['Cancelled', 'Completed'].includes(booking.status);
  switch (rule) {
    case 'welcome': return db.prepare('SELECT 1 FROM customers WHERE id = ?').get(c.customerId) ? { valid: true } : no('The customer no longer exists.');
    case 'inquiry': return db.prepare('SELECT 1 FROM leads WHERE id = ?').get(c.leadId) ? { valid: true } : no('The inquiry no longer exists.');
    case 'quotation': { const q = db.prepare('SELECT status FROM quotations WHERE id = ?').get(c.quotationId); return q && q.status === 'Sent' ? { valid: true } : no('The quotation is no longer in the Sent state.'); }
    case 'booking_confirmation': return booking && booking.status === 'Confirmed' ? { valid: true } : no('The booking is no longer confirmed.');
    case 'invoice_created': { const i = db.prepare('SELECT status FROM invoices WHERE id = ?').get(c.invoiceId); return i && i.status !== 'Cancelled' ? { valid: true } : no('The invoice no longer exists or was cancelled.'); }
    case 'payment_confirmation': { const p = db.prepare('SELECT invoice_id FROM payments WHERE id = ?').get(c.paymentId); if (!p) return no('The payment no longer exists.'); const i = db.prepare('SELECT status FROM invoices WHERE id = ?').get(p.invoice_id); return i && i.status !== 'Cancelled' ? { valid: true } : no('The invoice was cancelled.'); }
    case 'payment_due': case 'payment_overdue': {
      const i = db.prepare('SELECT status, remaining_amount, due_date FROM invoices WHERE id = ?').get(c.invoiceId);
      if (!i || i.status === 'Cancelled') return no('The invoice no longer exists or was cancelled.');
      if (i.status === 'Paid' || !(Number(i.remaining_amount) > 0.009)) return no('The invoice is fully paid.');
      if (bookingDead) return no('The booking is cancelled or completed.');
      const due = dateOnly(i.due_date); if (!due) return no('The invoice has no due date.');
      if (rule === 'payment_overdue' && !(today > due)) return no('The invoice is not overdue.');
      if (rule === 'payment_due' && today > due) return no('The due date has already passed.');
      return { valid: true };
    }
    case 'flight_reminder': {
      const f = db.prepare('SELECT status, departure_date, departure_time, departure_airport FROM flights WHERE id = ?').get(c.flightId);
      if (!f || /cancel/i.test(f.status || '')) return no('The flight no longer exists or was cancelled.');
      if (bookingDead) return no('The booking is cancelled or completed.');
      if (f.departure_date && zonedToUtcMs(dateOnly(f.departure_date), f.departure_time, tzService.forAirport(f.departure_airport).tz) <= nowMs) return no('The flight has already departed.');
      return { valid: true };
    }
    case 'hotel_reminder': { const h = db.prepare('SELECT check_in FROM hotels WHERE id = ?').get(c.hotelId); if (!h) return no('The hotel reservation no longer exists.'); if (bookingDead) return no('The booking is cancelled or completed.'); return { valid: true }; }
    case 'visa_update': { const v = db.prepare('SELECT status FROM visa_applications WHERE id = ?').get(c.visaId); return v && v.status === c.expectStatus ? { valid: true } : no('The visa status has changed since.'); }
    case 'umrah_reminder': {
      if (!booking || booking.booking_type !== 'Umrah') return no('The Umrah booking no longer exists.');
      if (booking.status !== 'Confirmed') return no('The booking is no longer confirmed.');
      const dep = dateOnly(booking.departure_date); if (!dep || today > dep) return no('The travel date has passed.');
      return { valid: true };
    }
    default: return no('Unknown automation rule.');
  }
}

/* ------------------------------------------------------------------ events */
const notBlockedConsumed = (alias, key) => `NOT EXISTS (SELECT 1 FROM email_automation_events e WHERE e.event_id = ${key} AND (e.status <> 'blocked' OR e.attempts >= ${BLOCKED_MAX_ATTEMPTS} OR e.updated_at > datetime('now', '-${BLOCKED_RETRY_MINUTES} minutes')))`;

/** Handles ONE event end to end. Returns { status, reason?, messageId? }. Safe to call twice for the same event: the second call does nothing. */
async function processEvent(rule, eventKey, c, facts = {}) {
  const db = getDb(); const eventId = `${rule}:${eventKey}`;
  let ev = db.prepare('SELECT * FROM email_automation_events WHERE event_id = ?').get(eventId);
  if (ev && !(ev.status === 'blocked' && ev.attempts < BLOCKED_MAX_ATTEMPTS)) return { status: 'duplicate' };
  if (ev && db.prepare(`SELECT 1 FROM email_automation_events WHERE event_id = ? AND updated_at > datetime('now', '-${BLOCKED_RETRY_MINUTES} minutes')`).get(eventId)) return { status: 'duplicate' };   // blocked events are re-tried slowly, not every scan
  if (!ev) db.prepare('INSERT INTO email_automation_events (event_id, rule_key, status, context_json) VALUES (?, ?, ?, ?)').run(eventId, rule, 'processing', JSON.stringify(c));
  const done = (status, reason, messageId) => {
    db.prepare("UPDATE email_automation_events SET status=?, reason=?, message_id=?, attempts = attempts + ?, updated_at=datetime('now') WHERE event_id=?").run(status, reason || null, messageId || null, status === 'blocked' ? 1 : 0, eventId);
    return { status, reason, messageId };
  };
  try {
    const v = validateEvent(rule, c); if (!v.valid) return done('skipped', v.reason);
    const decision = control.decide(rule, facts); if (!decision.allowed) return done('skipped', decision.reason);
    const cx = ctx.buildContext({ customerId: c.customerId, bookingId: c.bookingId, invoiceId: c.invoiceId, leadId: c.leadId, quotationId: c.quotationId });
    const to = cx.values.customer_email;
    if (!to || !isValidEmail(to)) return done('blocked', 'The customer has no valid email address.');
    if (cx.customerId && prefs.isBlocked(cx.customerId)) return done('skipped', 'The customer asked not to receive automated emails.');
    const account = settings.getAccountForSending(); if (!account) return done('blocked', 'No email account is set up.');
    const gen = await ai.generate({ kind: rule, customerId: c.customerId, bookingId: c.bookingId, invoiceId: c.invoiceId, leadId: c.leadId, quotationId: c.quotationId, strict: true });
    if (!gen.ok) return done('blocked', gen.message || 'The email could not be written.');
    const approval = decision.action === 'approval';
    // The invoice email must carry the invoice PDF (no PDF = no email, reported under Needs attention); a quotation PDF is included when it can be made.
    let doc = null;
    if (rule === 'invoice_created' || rule === 'quotation') {
      try { doc = await pdf.build(rule === 'invoice_created' ? 'invoice' : 'quotation', rule === 'invoice_created' ? c.invoiceId : c.quotationId); }
      catch (e) { if (rule === 'invoice_created') return done('blocked', e.message); }
    }
    const body = `${gen.body_html}${UNSUBSCRIBE_NOTE}`;
    const { message } = repo.createMessage({
      account_id: account.id, from_email: account.sender_email, to_emails: to, reply_to: account.reply_to, subject: gen.subject, body_html: body, body_text: null,
      category: CATEGORY_LABEL[rule], source: 'automation', ai_generated: gen.source === 'ai' ? 1 : 0, automation_rule: rule, event_id: `msg:${eventId}`,
      related_customer_id: cx.customerId, related_booking_id: cx.bookingId, related_invoice_id: cx.invoiceId,
      status: approval ? 'Pending Approval' : 'Queued', approval_status: approval ? 'Pending' : 'Not Required'
    });
    repo.log(message.id, 'automation', `${rule} (${decision.reason}) - text from ${gen.source}${gen.fallbackReason ? `, AI not used: ${gen.fallbackReason.message}` : ''}`);
    if (doc) {
      try { attachmentService.addBuffer(message.id, doc.fileName, doc.buffer, { internal: true }); }
      catch (e) {
        if (rule === 'invoice_created') {
          getDb().prepare("UPDATE email_messages SET status='Cancelled', error_code='ATTACHMENT_ERROR', error_message=?, updated_at=datetime('now') WHERE id=?").run(e.message, message.id);
          return done('blocked', `The invoice PDF could not be attached: ${e.message}`, message.id);
        }
        repo.log(message.id, 'attachment', `Quotation PDF not attached: ${e.message}`, 'warning');
      }
    }
    if (!approval) queue.enqueue(message.id);
    return done(approval ? 'pending_approval' : 'queued', decision.reason, message.id);
  } catch (e) { return done('error', e.message); }
}

/* ---------------------------------------------------------------- scanners */
// Each scanner returns candidate events: { key, ctx, facts }. They only SELECT; nothing is written until processEvent.
const scanners = {
  welcome: (db, now, tz, lim = 30) => db.prepare(`SELECT c.id FROM customers c WHERE COALESCE(c.email,'') <> '' AND ${notBlockedConsumed('c', "'welcome:customer:' || c.id")} ORDER BY c.id LIMIT ${lim}`).all()
    .map((r) => ({ key: `customer:${r.id}`, ctx: { customerId: r.id } })),
  inquiry: (db, now, tz, lim = 30) => db.prepare(`SELECT l.id FROM leads l WHERE l.status = 'New' AND COALESCE(l.email,'') <> '' AND ${notBlockedConsumed('l', "'inquiry:lead:' || l.id")} ORDER BY l.id LIMIT ${lim}`).all()
    .map((r) => ({ key: `lead:${r.id}`, ctx: { leadId: r.id } })),
  quotation: (db, now, tz, lim = 30) => db.prepare(`SELECT q.id, q.customer_id FROM quotations q WHERE q.status = 'Sent' AND ${notBlockedConsumed('q', "'quotation:quotation:' || q.id")} ORDER BY q.id LIMIT ${lim}`).all()
    .map((r) => ({ key: `quotation:${r.id}`, ctx: { quotationId: r.id, customerId: r.customer_id } })),
  booking_confirmation: (db, now, tz, lim = 30) => db.prepare(`SELECT b.id, b.customer_id FROM bookings b WHERE b.status = 'Confirmed' AND ${notBlockedConsumed('b', "'booking_confirmation:booking:' || b.id")} ORDER BY b.id LIMIT ${lim}`).all()
    .map((r) => ({ key: `booking:${r.id}`, ctx: { bookingId: r.id, customerId: r.customer_id } })),
  invoice_created: (db, now, tz, lim = 30) => db.prepare(`SELECT i.id, i.customer_id, i.booking_id FROM invoices i WHERE i.status <> 'Cancelled' AND ${notBlockedConsumed('i', "'invoice_created:invoice:' || i.id")} ORDER BY i.id LIMIT ${lim}`).all()
    .map((r) => ({ key: `invoice:${r.id}`, ctx: { invoiceId: r.id, customerId: r.customer_id, bookingId: r.booking_id } })),
  payment_confirmation: (db, now, tz, lim = 30) => db.prepare(`SELECT p.id, p.customer_id, p.invoice_id, i.booking_id, i.total, i.paid_amount FROM payments p JOIN invoices i ON i.id = p.invoice_id
      WHERE p.payment_type <> 'Refund' AND i.status <> 'Cancelled' AND ${notBlockedConsumed('p', "'payment_confirmation:payment:' || p.id")} ORDER BY p.id LIMIT ${lim}`).all()
    .map((r) => ({ key: `payment:${r.id}`, ctx: { paymentId: r.id, invoiceId: r.invoice_id, customerId: r.customer_id, bookingId: r.booking_id }, facts: { unusual_payment: Number(r.paid_amount) > Number(r.total) + 0.009 } })),
  visa_update: (db, now, tz, lim = 30) => db.prepare(`SELECT v.id, v.customer_id, v.booking_id, v.status FROM visa_applications v WHERE COALESCE(v.status,'') <> '' AND ${notBlockedConsumed('v', "'visa_update:visa:' || v.id || ':' || v.status")} ORDER BY v.id LIMIT ${lim}`).all()
    .map((r) => ({ key: `visa:${r.id}:${r.status}`, ctx: { visaId: r.id, customerId: r.customer_id, bookingId: r.booking_id, expectStatus: r.status }, facts: { visa_status: r.status } })),
  payment_due: (db, now, tz) => {
    const out = []; const today = todayStr(now, tz); const iv = getIntervals().payment_due.days_before;
    const rows = db.prepare("SELECT id, customer_id, booking_id, due_date FROM invoices WHERE status IN ('Unpaid','Partially Paid') AND remaining_amount > 0.009 AND due_date IS NOT NULL").all();
    for (const r of rows) { const due = dateOnly(r.due_date); if (!due) continue;
      for (const d of iv) { const target = addDays(due, -d); if (today >= target && today <= addDays(target, 1) && today <= due) out.push({ key: `invoice:${r.id}:due-${d}`, ctx: { invoiceId: r.id, customerId: r.customer_id, bookingId: r.booking_id } }); } }
    return out;
  },
  payment_overdue: (db, now, tz) => {
    const out = []; const today = todayStr(now, tz); const iv = getIntervals().payment_overdue.days_after;
    const rows = db.prepare("SELECT id, customer_id, booking_id, due_date FROM invoices WHERE status IN ('Unpaid','Partially Paid') AND remaining_amount > 0.009 AND due_date IS NOT NULL").all();
    for (const r of rows) { const due = dateOnly(r.due_date); if (!due) continue;
      for (const d of iv) { const target = addDays(due, d); if (today >= target && today <= addDays(target, 2) && today > due) out.push({ key: `invoice:${r.id}:overdue-${d}`, ctx: { invoiceId: r.id, customerId: r.customer_id, bookingId: r.booking_id } }); } }
    return out;
  },
  flight_reminder: (db, now, tz) => {
    const out = []; const iv = getIntervals().flight_reminder.hours_before;
    const rows = db.prepare("SELECT f.id, f.booking_id, f.departure_date, f.departure_time, f.departure_airport, b.customer_id FROM flights f JOIN bookings b ON b.id = f.booking_id WHERE COALESCE(f.status,'') NOT LIKE 'Cancel%' AND f.departure_date IS NOT NULL AND b.status NOT IN ('Cancelled','Completed')").all();
    for (const r of rows) { const dep = dateOnly(r.departure_date); if (!dep) continue; const depMs = zonedToUtcMs(dep, r.departure_time, tzService.forAirport(r.departure_airport).tz);
      for (const h of iv) { if (now >= depMs - h * 3600000 && now < depMs) out.push({ key: `flight:${r.id}:${h}h`, ctx: { flightId: r.id, bookingId: r.booking_id, customerId: r.customer_id } }); } }
    return out;
  },
  hotel_reminder: (db, now, tz) => {
    const out = []; const iv = getIntervals().hotel_reminder.hours_before;
    const rows = db.prepare("SELECT h.id, h.booking_id, h.check_in, h.city, h.address, b.customer_id FROM hotels h JOIN bookings b ON b.id = h.booking_id WHERE h.check_in IS NOT NULL AND b.status NOT IN ('Cancelled','Completed')").all();
    for (const r of rows) { const ci = dateOnly(r.check_in); if (!ci) continue; const ciMs = zonedToUtcMs(ci, '00:00', tzService.forCity(r.city, r.address).tz);
      for (const h of iv) { if (now >= ciMs - h * 3600000 && now < ciMs + 86400000) out.push({ key: `hotel:${r.id}:${h}h`, ctx: { hotelId: r.id, bookingId: r.booking_id, customerId: r.customer_id } }); } }
    return out;
  },
  umrah_reminder: (db, now, tz) => {
    const out = []; const today = todayStr(now, tz); const iv = getIntervals().umrah_reminder.days_before;
    const rows = db.prepare("SELECT id, customer_id, departure_date FROM bookings WHERE booking_type = 'Umrah' AND status = 'Confirmed' AND departure_date IS NOT NULL").all();
    for (const r of rows) { const dep = dateOnly(r.departure_date); if (!dep) continue;
      for (const d of iv) { const target = addDays(dep, -d); if (today >= target && today <= addDays(target, 1) && today <= dep) out.push({ key: `booking:${r.id}:umrah-${d}`, ctx: { bookingId: r.id, customerId: r.customer_id } }); } }
    return out;
  }
};
const TIMED = new Set(['payment_due', 'payment_overdue', 'flight_reminder', 'hotel_reminder', 'umrah_reminder']);

/**
 * First time automation runs: everything that already exists is marked 'baseline' so switching automation on never emails the whole
 * existing customer base. Only things that happen (or fall due) AFTER this moment produce emails.
 */
function ensureBaseline() {
  if (settings.plainGet('automation_baseline_done', '') === '1') return false;
  const db = getDb();
  db.transaction(() => {
    for (const [rule, sc] of Object.entries(scanners)) {
      if (TIMED.has(rule)) continue;
      const rows = sc(db, clock.now(), settings.getTimezone(), 1000000);
      const ins = db.prepare("INSERT OR IGNORE INTO email_automation_events (event_id, rule_key, status, reason, context_json) VALUES (?, ?, 'baseline', 'Existed before automation was switched on', ?)");
      for (const r of rows) ins.run(`${rule}:${r.key}`, rule, JSON.stringify(r.ctx));
    }
    settings.plainSet('automation_baseline_done', '1'); settings.plainSet('automation_since', new Date().toISOString());
  })();
  return true;
}

/** Called once at start-up: an event left in 'processing' by a crash is forgotten so it is evaluated again. */
function recoverEvents() { return getDb().prepare("DELETE FROM email_automation_events WHERE status = 'processing'").run().changes; }

/** One pass over all rules. Does nothing at all while the master switch is off or the emergency pause is on. */
async function scan(nowMs = clock.now()) {
  const state = control.getState();
  if (state.paused || !state.master) return { ran: false, reason: state.paused ? 'paused' : 'master off', created: 0 };
  const db = getDb(); const tz = settings.getTimezone();
  ensureBaseline();
  const stats = { ran: true, created: 0, skipped: 0, blocked: 0, handled: 0 }; let budget = MAX_NEW_PER_SCAN;
  for (const rule of Object.keys(scanners)) {
    if (budget <= 0) break;
    if (!control.decide(rule, {}).allowed) continue;           // switched off at some level: events are NOT consumed, they wait
    let cands; try { cands = scanners[rule](db, nowMs, tz); } catch (e) { continue; }
    for (const cand of cands) {
      if (budget <= 0) break;
      if (!control.getState().master || control.getState().paused) return { ...stats, stoppedEarly: true };   // pause pressed mid-scan
      const r = await processEvent(rule, cand.key, cand.ctx, cand.facts || {});
      if (r.status === 'duplicate') continue;
      budget--; stats.handled++;
      if (r.status === 'queued' || r.status === 'pending_approval') stats.created++; else if (r.status === 'blocked') stats.blocked++; else stats.skipped++;
    }
  }
  return stats;
}

/** Events that need a human: missing data / no email address / errors, newest first. */
function attention(limit = 30) {
  return getDb().prepare("SELECT event_id, rule_key, status, reason, attempts, updated_at FROM email_automation_events WHERE status IN ('blocked','error') ORDER BY updated_at DESC LIMIT ?").all(limit);
}
function eventForMessage(messageId) {
  const m = repo.getMessage(messageId); if (!m || !m.event_id) return null;
  const evId = String(m.event_id).replace(/^msg:/, '');
  const ev = getDb().prepare('SELECT * FROM email_automation_events WHERE event_id = ?').get(evId);
  return ev ? { ...ev, ctx: JSON.parse(ev.context_json || '{}') } : null;
}
function markEvent(eventId, status, reason) { getDb().prepare("UPDATE email_automation_events SET status=?, reason=?, updated_at=datetime('now') WHERE event_id=?").run(status, reason || null, eventId); }

module.exports = { DEFAULT_INTERVALS, getIntervals, saveIntervals, maxRetries, saveMaxRetries, validateEvent, processEvent, scan, ensureBaseline, recoverEvents, attention, eventForMessage, markEvent, zonedToUtcMs, todayStr, addDays };
