/**
 * Follow-ups, tasks and deadlines that the workflow creates by itself, so nobody has to remember them:
 *
 *   new lead              -> follow-up "first contact" tomorrow (done when the lead is contacted, dropped when Won/Lost)
 *   quotation sent        -> follow-up to chase it in 2 days (never later than its expiry); done when the customer
 *                            accepts / it becomes a booking, dropped when rejected / expired
 *   booking confirmed     -> tasks: collect documents, collect the final balance, send vouchers and briefing;
 *                            deadlines: submit visas (30 days before), issue tickets / confirm hotels (21 days before)
 *   booking cancelled     -> its open automatic items are cancelled
 *   booking completed     -> follow-ups: ask for feedback (a week after return) and offer next season (~10 months)
 *
 * Every item carries an `auto_key` so running again never duplicates it, and only items WITH that key are ever
 * touched automatically - anything a person typed in by hand is left alone. Due dates are set when the item is created
 * and are not moved afterwards, so a person can change them freely.
 * Nothing here may stop a sale: callers run it inside their own transaction and it only does idempotent inserts/updates.
 */

const wf = require('./workflowSettings');

function localDate(offsetDays = 0, from) {
  const d = from ? new Date(`${String(from).slice(0, 10)}T12:00:00`) : new Date();
  if (Number.isNaN(d.getTime())) return localDate(offsetDays);
  d.setDate(d.getDate() + offsetDays);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}
const today = () => localDate(0);
const notBeforeToday = (iso) => (iso < today() ? today() : iso);

const OPEN = "('Pending', 'In Progress', 'Overdue')";

function addFollowUp(db, { key, date, customerId, leadId, bookingId, userId, priority, purpose, notes, contactName, contactPhone }) {
  db.prepare(
    `INSERT OR IGNORE INTO follow_ups (follow_up_date, customer_id, lead_id, booking_id, assigned_user_id, priority, purpose, notes, contact_name, contact_phone, status, auto_key)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'Pending', ?)`
  ).run(date, customerId || null, leadId || null, bookingId || null, userId || null, priority || 'Medium', purpose, notes || null, contactName || null, contactPhone || null, key);
}

function addTask(db, { key, title, description, due, bookingId, customerId, userId, priority }) {
  db.prepare(
    `INSERT OR IGNORE INTO tasks (title, description, assigned_user_id, priority, due_date, booking_id, customer_id, status, auto_key)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'Pending', ?)`
  ).run(title, description || null, userId || null, priority || 'Medium', due, bookingId || null, customerId || null, key);
}

function addDeadline(db, { key, type, title, due, bookingId, notes }) {
  db.prepare(
    `INSERT OR IGNORE INTO deadlines (deadline_type, title, due_date, booking_id, status, notes, auto_key) VALUES (?, ?, ?, ?, 'Pending', ?, ?)`
  ).run(type, title, due, bookingId, notes || null, key);
}

function closeFollowUps(db, whereSql, params, status) {
  db.prepare(`UPDATE follow_ups SET status = ?, updated_at = datetime('now') WHERE auto_key IS NOT NULL AND status IN ${OPEN} AND ${whereSql}`).run(status, ...params);
}

// ---- Leads --------------------------------------------------------------------------------------------------------
function onLeadCreated(db, leadId) {
  const lead = db.prepare('SELECT id, full_name, phone, status, assigned_agent_id FROM leads WHERE id = ?').get(leadId);
  if (!lead || ['Won', 'Lost'].includes(lead.status)) return;
  addFollowUp(db, {
    key: `lead:${lead.id}:first-contact`, date: localDate(wf.num('wf_first_contact_days')), leadId: lead.id, userId: lead.assigned_agent_id, priority: 'High',
    purpose: 'First contact', notes: `Contact ${lead.full_name} about the inquiry.`, contactName: lead.full_name, contactPhone: lead.phone
  });
}

function onLeadStatus(db, leadId, status) {
  if (status && status !== 'New') closeFollowUps(db, 'lead_id = ? AND auto_key = ?', [leadId, `lead:${leadId}:first-contact`], 'Completed');
  if (status === 'Won' || status === 'Lost') closeFollowUps(db, "lead_id = ? AND auto_key LIKE 'lead:%'", [leadId], 'Cancelled');
}

// ---- Quotations ---------------------------------------------------------------------------------------------------
function onQuotationStatus(db, quotationId, status) {
  const q = db.prepare('SELECT id, quotation_number, lead_id, customer_id, valid_until FROM quotations WHERE id = ?').get(quotationId);
  if (!q) return;
  const key = `quotation:${q.id}:chase`;
  if (status === 'Sent') {
    let due = localDate(wf.num('wf_quotation_chase_days'));
    if (q.valid_until && q.valid_until >= today() && q.valid_until < due) due = q.valid_until; // never chase after it has lapsed
    addFollowUp(db, {
      key, date: due, customerId: q.customer_id, leadId: q.lead_id, purpose: 'Chase quotation',
      notes: `Quotation ${q.quotation_number} was sent - has the customer decided?`
    });
    // sent again after being withdrawn / revised: reopen the same follow-up with a fresh date
    db.prepare(`UPDATE follow_ups SET status = 'Pending', follow_up_date = ?, updated_at = datetime('now') WHERE auto_key = ? AND status = 'Cancelled'`).run(due, key);
  } else if (status === 'Accepted' || status === 'Converted') closeFollowUps(db, 'auto_key = ?', [key], 'Completed');
  else if (['Rejected', 'Expired', 'Draft'].includes(status)) closeFollowUps(db, 'auto_key = ?', [key], 'Cancelled');
}

/** Called after the expiry job: a lapsed quotation no longer needs chasing. */
function onQuotationsExpired(db) {
  db.prepare(
    `UPDATE follow_ups SET status = 'Cancelled', updated_at = datetime('now')
     WHERE auto_key IN (SELECT 'quotation:' || id || ':chase' FROM quotations WHERE status = 'Expired') AND status IN ${OPEN}`
  ).run();
}

// ---- Bookings -----------------------------------------------------------------------------------------------------
function onBookingSaved(db, bookingId) {
  const b = db.prepare('SELECT * FROM bookings WHERE id = ?').get(bookingId);
  if (!b) return;
  const code = b.booking_code;
  const dep = b.departure_date ? String(b.departure_date).slice(0, 10) : null;
  const ops = b.operations_agent_id || null;

  if (b.status === 'Cancelled' || b.status === 'Completed') {
    for (const t of ['tasks', 'deadlines']) {
      db.prepare(`UPDATE ${t} SET status = 'Cancelled' WHERE booking_id = ? AND auto_key LIKE 'booking:%' AND status IN ${OPEN}`).run(bookingId);
    }
    closeFollowUps(db, "booking_id = ? AND auto_key LIKE 'booking:%' AND auto_key NOT LIKE '%:feedback' AND auto_key NOT LIKE '%:next-season'", [bookingId], 'Cancelled');
  }

  if (b.status === 'Completed') {
    const ret = (b.return_date || b.departure_date || today()).slice(0, 10);
    addFollowUp(db, {
      key: `booking:${b.id}:feedback`, date: notBeforeToday(localDate(wf.num('wf_feedback_days'), ret)), customerId: b.customer_id, bookingId: b.id, purpose: 'Ask for feedback',
      notes: `Ask how the trip (${code}) went and whether anything needs putting right.`
    });
    addFollowUp(db, {
      key: `booking:${b.id}:next-season`, date: notBeforeToday(localDate(wf.num('wf_next_season_days'), ret)), customerId: b.customer_id, bookingId: b.id, purpose: 'Offer next season',
      notes: `Past customer (${code}): offer the next Umrah / Hajj / tour season.`
    });
    return;
  }

  if (b.status !== 'Confirmed') return;
  if (dep && dep < today()) return; // already travelling or travelled: nothing useful to schedule
  const before = (days) => notBeforeToday(localDate(-days, dep)); // `days` before departure, never in the past
  const needs=require('./travelRules')(db.prepare('SELECT * FROM bookings WHERE id=?').get(b.id));
  const visaTypes = ['Umrah', 'Hajj', 'Visa'];
  const tripTypes = ['Umrah', 'Hajj', 'Tour', 'Flight', 'Hotel'];

  // Documents come first: within 3 days of confirming, and in any case 30 days before departure.
  const soon = localDate(wf.num('wf_documents_days'));
  const docsDue = dep ? notBeforeToday(before(wf.num('wf_visa_days')) < soon ? before(wf.num('wf_visa_days')) : soon) : soon;
  addTask(db, {
    key: `booking:${b.id}:documents`, title: !needs.passport?`Collect traveller details - ${code}`:`Collect passports and documents - ${code}`, priority: 'High', bookingId: b.id, customerId: b.customer_id, userId: ops,
    due: docsDue, description: !needs.passport?'Collect applicable identity and emergency contacts.':`Passport copies (valid ${wf.num('wf_passport_months')} months after the trip), photos and vaccination papers for every traveller.`
  });
  if (!dep) return; // the date-driven items below need a departure date; they appear once one is set and the booking is saved again

  if (needs.visa) {
    addDeadline(db, { key: `booking:${b.id}:visa`, type: 'Visa', title: `Submit visa applications - ${code}`, due: before(wf.num('wf_visa_days')), bookingId: b.id });
  }
  if (needs.flight||needs.hotel) {
    addDeadline(db, { key: `booking:${b.id}:ticketing`, type: 'Ticketing', title: `${[needs.flight&&"Issue tickets",needs.hotel&&"Confirm hotels"].filter(Boolean).join(" and ")} - ${code}`, due: before(wf.num('wf_ticketing_days')), bookingId: b.id });
  }
  addTask(db, {
    key: `booking:${b.id}:balance`, title: `Collect final balance - ${code}`, priority: 'High', bookingId: b.id, customerId: b.customer_id, userId: ops,
    due: before(wf.num('wf_balance_days')), description: 'Balance should be fully received before departure.'
  });
  addTask(db, {
    key: `booking:${b.id}:briefing`, title: `Send vouchers and travel briefing - ${code}`, priority: 'Medium', bookingId: b.id, customerId: b.customer_id, userId: ops,
    due: before(wf.num('wf_briefing_days')), description: 'Included services, meeting point and contact numbers.'
  });
}

// ---- Clean-up when a record is deleted (automatic rows must never block a delete) ---------------------------------
function purge(db, { leadId, customerId, bookingId, quotationId }) {
  const del = (table, col, id) => db.prepare(`DELETE FROM ${table} WHERE ${col} = ? AND auto_key IS NOT NULL`).run(id);
  if (leadId) del('follow_ups', 'lead_id', leadId);
  if (customerId) { del('follow_ups', 'customer_id', customerId); del('tasks', 'customer_id', customerId); }
  if (bookingId) { del('follow_ups', 'booking_id', bookingId); del('tasks', 'booking_id', bookingId); del('deadlines', 'booking_id', bookingId); }
  if (quotationId) db.prepare('DELETE FROM follow_ups WHERE auto_key = ?').run(`quotation:${quotationId}:chase`);
}

module.exports = { onLeadCreated, onLeadStatus, onQuotationStatus, onQuotationsExpired, onBookingSaved, purge, localDate };
