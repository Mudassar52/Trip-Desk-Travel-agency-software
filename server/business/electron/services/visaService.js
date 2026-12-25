const { getDb } = require('../../src/database/db');
const { makeCrudService } = require('./genericCrud');
const { assertValidDate } = require('./validation');

const STATUSES = ['Documents Pending', 'Ready to Apply', 'Applied', 'Processing', 'Approved', 'Rejected', 'Expired'];

const FIELDS = [
  'customer_id', 'traveller_id', 'booking_id', 'country', 'visa_type', 'application_date',
  'submission_date', 'approval_date', 'expiry_date', 'application_number', 'status', 'notes',
  'supplier_id', 'package_component_id',
  'visa_number', 'passport_number', 'issue_date', 'cost', 'selling_price', 'gov_fee', 'service_charge'
];

function validate(payload) {
  if (!payload.customer_id) throw new Error('A customer must be selected.');
  if (!payload.country || !payload.country.trim()) throw new Error('Country is required.');
  if (payload.status && !STATUSES.includes(payload.status)) throw new Error('Please select a valid visa status.');
  const dates = { application_date: 'Application date', submission_date: 'Submission date', approval_date: 'Approval date', expiry_date: 'Expiry date', issue_date: 'Issue date' };
  for (const [k, label] of Object.entries(dates)) assertValidDate(payload[k], label);
  const d = (k) => (payload[k] ? String(payload[k]).slice(0, 10) : '');
  if (d('expiry_date') && d('application_date') && d('expiry_date') < d('application_date')) throw new Error('Visa expiry date cannot be before the application date.');
  if (d('expiry_date') && d('submission_date') && d('expiry_date') < d('submission_date')) throw new Error('Visa expiry date cannot be before the submission date.');
  if (d('approval_date') && d('submission_date') && d('approval_date') < d('submission_date')) throw new Error('Approval date cannot be before the submission date.');
}

const crud = makeCrudService('visa_applications', FIELDS, { validate, recordLabelField: 'country' });

function list({ search = '', status = '', dateFrom = '', dateTo = '', bookingId = null, page = 1, pageSize = 20 } = {}) {
  // Overridden (rather than the generic list()) to also surface the applicant's and the booking holder's names, the
  // booking code and passenger count - and to flag visas expiring soon (Section 13: expiry reminders).
  const db = getDb();
  const conditions = [];
  const params = {};
  if (search && search.trim()) {
    conditions.push(`(c.full_name LIKE @q OR t.full_name LIKE @q OR v.country LIKE @q OR v.application_number LIKE @q OR v.visa_number LIKE @q
      OR v.passport_number LIKE @q OR c.passport_number LIKE @q OR t.passport_number LIKE @q OR b.booking_code LIKE @q)`);
    params.q = `%${search.trim()}%`;
  }
  if (status) { conditions.push('v.status = @status'); params.status = status; }
  if (dateFrom) { conditions.push('COALESCE(v.application_date, date(v.created_at)) >= @dateFrom'); params.dateFrom = String(dateFrom).slice(0, 10); }
  if (dateTo) { conditions.push('COALESCE(v.application_date, date(v.created_at)) <= @dateTo'); params.dateTo = String(dateTo).slice(0, 10); }
  if (bookingId) { conditions.push('v.booking_id = @bookingId'); params.bookingId = bookingId; }
  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
  const from = `FROM visa_applications v JOIN customers c ON c.id = v.customer_id LEFT JOIN travellers t ON t.id = v.traveller_id
    LEFT JOIN bookings b ON b.id = v.booking_id LEFT JOIN suppliers s ON s.id = v.supplier_id`;

  const total = db.prepare(`SELECT COUNT(*) AS c ${from} ${where}`).get(params).c;
  const offset = (Math.max(1, page) - 1) * pageSize;
  const rows = db
    .prepare(
      `SELECT v.*, COALESCE(t.full_name, c.full_name) AS customer_name, c.full_name AS holder_name, b.booking_code, b.number_of_passengers, s.name AS supplier_name
       ${from} ${where}
       ORDER BY v.created_at DESC, v.id DESC LIMIT @limit OFFSET @offset`
    )
    .all({ ...params, limit: pageSize, offset });

  const now = new Date(require('./travelWorkflow').today()+'T00:00:00Z');
  const in30Days = new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000);
  const withFlags = rows.map((r) => ({
    ...r,
    expiringSoon: !!r.expiry_date && r.status === 'Approved' && new Date(r.expiry_date) <= in30Days && new Date(r.expiry_date) >= now
  }));

  return { rows: withFlags, total, page, pageSize };
}

function getExpiringSoon(days = 30) {
  const db = getDb();
  return db
    .prepare(
      `SELECT v.*, COALESCE(t.full_name, c.full_name) AS customer_name FROM visa_applications v
       JOIN customers c ON c.id = v.customer_id LEFT JOIN travellers t ON t.id = v.traveller_id
       WHERE v.status = 'Approved' AND v.expiry_date IS NOT NULL
       AND date(v.expiry_date) BETWEEN date('now') AND date('now', '+' || ? || ' days')
       ORDER BY v.expiry_date ASC`
    )
    .all(days);
}

function listByBooking(bookingId) {
  const db = getDb();
  return db
    .prepare(
      `SELECT v.*, COALESCE(t.full_name, c.full_name) AS customer_name FROM visa_applications v
       JOIN customers c ON c.id = v.customer_id LEFT JOIN travellers t ON t.id = v.traveller_id
       WHERE v.booking_id = ? ORDER BY v.created_at DESC`
    )
    .all(bookingId);
}

/**
 * One visa application per person on the booking (the lead customer + every traveller), all linked to the booking and
 * starting at "Documents Pending". People who already have an application for that country on this booking are skipped,
 * so it is safe to press twice.
 */
function createForBooking(bookingId, { country, visa_type, include_lead = true } = {}) {
  const db = getDb();
  if (!country || !String(country).trim()) throw new Error('Country is required.');
  const booking = db.prepare('SELECT id, customer_id FROM bookings WHERE id = ?').get(bookingId);
  if (!booking) throw new Error('Booking not found.');
  const travellers = require('./bookingMembers').travellersOf(db, bookingId); // the holder is the lead: never a second application
  const lead = db.prepare('SELECT passport_number FROM customers WHERE id = ?').get(booking.customer_id);
  let created = 0; let skipped = 0;
  db.transaction(() => {
    db.prepare('SELECT id FROM bookings WHERE id=? FOR UPDATE').get(bookingId);
    const base = { booking_id: bookingId, country: country.trim(), visa_type: visa_type || null, status: 'Documents Pending' };
    const fees = require('./visaFeeService').suggest(base.country, base.visa_type); // default fees from the schedule, if one is set up
    if (fees) Object.assign(base, fees);
    if (include_lead) {
      const has = db.prepare('SELECT id FROM visa_applications WHERE booking_id = ? AND customer_id = ? AND traveller_id IS NULL AND country = ?').get(bookingId, booking.customer_id, base.country);
      if (has) skipped += 1;
      else { crud.create({ ...base, customer_id: booking.customer_id, traveller_id: null, passport_number: (lead && lead.passport_number) || null }); created += 1; }
    }
    for (const t of travellers) {
      const has = db.prepare('SELECT id FROM visa_applications WHERE booking_id = ? AND traveller_id = ? AND country = ?').get(bookingId, t.id, base.country);
      if (has) skipped += 1;
      else { crud.create({ ...base, customer_id: booking.customer_id, traveller_id: t.id, passport_number: t.passport_number || null }); created += 1; }
    }
  })();
  return { created, skipped };
}

const visaFees = require('./visaFeeService');
const groupLink = require('./groupLinkService');
const appOf = (id) => getDb().prepare('SELECT id, customer_id, booking_id FROM visa_applications WHERE id = ?').get(id);
// A visa change refreshes the visa status of every group that person travels in (the group status is rolled up, not typed).
const flow=require('./travelWorkflow');
function create(payload){
  return getDb().transaction(()=>{
    flow.checkVisa({...payload,checklist:null});
    const r=crud.create(visaFees.applyFees(payload));
    flow.log('Visa',r.id,payload.status||'Documents Pending');
    groupLink.refreshForVisa(appOf(r.id));
    return r;
  })();
}
function update(id,payload){
  const db=getDb();
  return db.transaction(()=>{
    const v=db.prepare('SELECT * FROM visa_applications WHERE id=? FOR UPDATE').get(id);
    if(!v)throw Error('Visa application not found.');
    if(payload.workflow_revision!=null && payload.workflow_revision!==v.workflow_revision)throw Error('Application changed. Reload it first.');
    const next={...v,...payload,checklist:v.checklist};
    if(next.status!==v.status)throw Error('Use Visa Tracking to change stages.');
    flow.checkVisa(next,v);
    const r=crud.update(id,visaFees.applyFees({customer_id:v.customer_id,country:v.country,...payload},v));
    db.prepare('UPDATE visa_applications SET workflow_revision=workflow_revision+1 WHERE id=?').run(id);
    if(next.status!==v.status)flow.log('Visa',id,next.status);
    groupLink.refreshForVisa(appOf(id));
    return r;
  })();
}
const remove = (id, ...rest) => { const before = appOf(id); const r = crud.remove(id, ...rest); groupLink.refreshForVisa(before); return r; };

module.exports = { ...crud, create, update, remove, list, getExpiringSoon, listByBooking, createForBooking, STATUSES };
