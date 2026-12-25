/**
 * Departure gate: is this booking actually ready to travel?
 *
 * Worked out live from the real records (nothing is typed in), so it can never drift:
 *   - booking is confirmed (not still Inquiry / Pending);
 *   - every sold passenger is named;
 *   - every traveller has a passport number AND an expiry that stays valid at least 6 months after the return date
 *     (Saudi entry rule of thumb) - the check that stops a family being refused at the airport;
 *   - visa approved for every traveller (Umrah / Hajj / Visa bookings);
 *   - flights ticketed, hotels confirmed (when the booking has them);
 *   - the balance is fully paid.
 * Each finding is a blocker (must be fixed or knowingly overridden) or a warning (worth a look).
 *
 * "Signing off" records WHO says it is ready and WHEN; if blockers exist the person must give a reason, which is kept.
 * The sign-off is stored separately from the booking status on purpose - status values drive reports and dashboards.
 */
const { getDb } = require('../../src/database/db');
const bookingDossierService = require('./bookingDossierService');
const wf = require('./workflowSettings');
const { travellersOf, leadOf, isLeadListed } = require('./bookingMembers');

const VISA_TYPES = ['Umrah', 'Hajj', 'Visa'];
const TRIP_TYPES = ['Umrah', 'Hajj', 'Tour'];

function addMonths(isoDate, months) {
  const d = new Date(`${String(isoDate).slice(0, 10)}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) return null;
  d.setUTCMonth(d.getUTCMonth() + months);
  return d.toISOString().slice(0, 10);
}

function daysUntil(isoDate) {
  if (!isoDate) return null;
  const d = new Date(`${String(isoDate).slice(0, 10)}T00:00:00Z`);
  const today = new Date(`${new Date().toISOString().slice(0, 10)}T00:00:00Z`);
  return Math.round((d - today) / 86400000);
}

function check(bookingId) {
  const db = getDb();
  const b = db.prepare('SELECT * FROM bookings WHERE id = ?').get(bookingId);
  if (!b) throw new Error('Booking not found.');
  const needs=require('./travelRules')(b);
  const base = { booking_id: b.id, ready_at: b.ready_at || null, ready_override_reason: b.ready_override_reason || null };
  if (b.status === 'Cancelled' || b.status === 'Completed') {
    return { ...base, applicable: false, ready: false, blockers: 0, warnings: 0, items: [], days_to_departure: null };
  }

  const items = [];
  const add = (key, label, status, detail) => items.push({ key, label, status, detail: detail || '' });
  const travelEnd = b.return_date || b.departure_date;
  const passportMonths = wf.num('wf_passport_months');
  const mustBeValidUntil = travelEnd ? addMonths(travelEnd, passportMonths) : null;
  const isTrip = TRIP_TYPES.includes(b.booking_type);

  // 1. Confirmed
  if (['Inquiry', 'Pending'].includes(b.status)) add('status', 'Booking confirmed', 'blocker', `Still ${b.status}. Confirm it once the deposit is received.`);
  else add('status', 'Booking confirmed', 'ok');

  // 2. Passengers named: the lead (booking holder, a customer record) + the other people named on the booking.
  //    The holder is one person: counted once, however many times they may have been typed in.
  const holder = leadOf(db, b.id);
  const lead = holder && isLeadListed(db, holder.id) ? holder : null; // the holder is a passenger only when entered as a traveller
  const travellers = travellersOf(db, b.id).sort((x, y) => String(x.full_name).localeCompare(String(y.full_name)));
  const named = travellers.length + (lead ? 1 : 0);
  const headcount = Math.max(b.number_of_passengers || 1, 1);
  if (named === 0) add('passengers', 'Passengers named', 'blocker', `None of the ${headcount} passenger(s) is named yet.`);
  else if (named < headcount) add('passengers', 'Passengers named', 'blocker', `${named} of ${headcount} passengers named.`);
  else add('passengers', 'Passengers named', 'ok', `${named} of ${headcount}`);

  // 3. Passports, per person (the lead first)
  if (needs.passport&&!travelEnd) add('passport-dates', 'Passport validity', 'warn', 'No departure or return date on the booking, so passport validity cannot be checked.');
  const people = [...(lead ? [{ key: 'lead', id: 'lead', full_name: lead.full_name, passport_number: lead.passport_number, passport_expiry_date: lead.passport_expiry_date }] : []),
    ...travellers.map((t) => ({ key: String(t.id), id: t.id, full_name: t.full_name, passport_number: t.passport_number, passport_expiry_date: t.passport_expiry_date }))];
  for (const t of needs.passport?people:[]) {
    const key = `passport:${t.key}`;
    const label = `Passport - ${t.full_name}`;
    if (!t.passport_number) add(key, label, 'blocker', 'No passport number recorded.');
    else if (!t.passport_expiry_date) add(key, label, 'blocker', 'Passport expiry date not recorded.');
    else if (mustBeValidUntil && t.passport_expiry_date < mustBeValidUntil) {
      const expired = t.passport_expiry_date < new Date().toISOString().slice(0, 10);
      add(key, label, 'blocker', expired
        ? `Passport expired on ${t.passport_expiry_date}.`
        : `Expires ${t.passport_expiry_date}, but must be valid until ${mustBeValidUntil} (${passportMonths} months after the trip).`);
    } else add(key, label, 'ok', t.passport_expiry_date ? `Valid until ${t.passport_expiry_date}` : '');
  }

  // 4. Visas, per person. A visa application with no person on it is the lead's; an approved one beyond the lead's own
  //    covers one more person that has none of their own (an old booking-level visa).
  const visas = db.prepare("SELECT traveller_id, status FROM visa_applications WHERE booking_id = ? AND COALESCE(status,'')<>'Cancelled'").all(b.id);
  if (needs.visa || visas.length) {
    const unlinked = visas.filter((v) => !v.traveller_id);
    let spare = unlinked.filter((v) => v.status === 'Approved').length;
    if (lead) {
      const key = 'visa:lead';
      const label = `Visa - ${lead.full_name}`;
      if (unlinked.some((v) => v.status === 'Approved')) { spare -= 1; add(key, label, 'ok', 'Approved'); }
      else if (unlinked.length) add(key, label, 'blocker', `Visa is ${unlinked[unlinked.length - 1].status}.`);
      else add(key, label, 'blocker', 'No visa application yet.');
    }
    for (const t of travellers) {
      const own = visas.filter((v) => v.traveller_id === t.id);
      const key = `visa:${t.id}`;
      const label = `Visa - ${t.full_name}`;
      if (own.some((v) => v.status === 'Approved')) add(key, label, 'ok', 'Approved');
      else if (!own.length && spare > 0) { spare -= 1; add(key, label, 'ok', 'Approved (booking-level visa)'); }
      else if (own.length) add(key, label, 'blocker', `Visa is ${own[own.length - 1].status}.`);
      else add(key, label, 'blocker', 'No visa application yet.');
    }
    if (!people.length && !visas.length) add('visa', 'Visas', 'blocker', 'No visa applications on this booking.');
  }

  const shared=require('./planStore').references(db,b,bookingDossierService.header(b.id).package_snapshot)
  const linked=table=>shared.some(x=>x.table===table&&!['Review required','Cancelled'].includes(x.status))
  for(const item of shared){
    const blocked=['Review required','Cancelled'].includes(item.status)
    const pending=['Scheduled','Pending','Documents Pending'].includes(item.status)
    add('shared:'+item.key,'Group '+item.service,blocked?'blocker':pending?'warn':'ok',item.status)
  }
  // 5. Flights
  const flights = db.prepare(`SELECT pnr, ticket_number FROM flights WHERE booking_id = ? AND COALESCE(status, '') <> 'Cancelled'`).all(b.id);
  const withdrawn=table=>db.prepare("SELECT 1 FROM "+table+" WHERE booking_id=? AND status='Cancelled'").get(b.id)
  if (!flights.length) { if (needs.flight&&!linked('flights')&&!withdrawn('flights')) add('flights', 'Flights', 'warn', 'No flight on this booking.'); }
  else {
    const open = flights.filter((f) => !f.pnr && !f.ticket_number).length;
    if (open) add('flights', 'Flights ticketed', 'blocker', `${open} of ${flights.length} flight(s) have no PNR or ticket number.`);
    else add('flights', 'Flights ticketed', 'ok');
  }

  if(needs.independent&&!visas.length&&!b.entry_verified)add('entry','Independent travel authorization','blocker','Verify the travellers’ entry documents separately.');
  // 6. Hotels
  const hotels = db.prepare(`SELECT confirmation_number FROM hotels WHERE booking_id = ? AND COALESCE(status, '') <> 'Cancelled'`).all(b.id);
  if (!hotels.length) { if (needs.hotel&&!linked("hotels")&&!withdrawn("hotels")) add('hotels', 'Hotels', 'warn', 'No hotel on this booking.'); }
  else {
    const open = hotels.filter((h) => !h.confirmation_number).length;
    if (open) add('hotels', 'Hotels confirmed', 'blocker', `${open} of ${hotels.length} hotel(s) have no confirmation number.`);
    else add('hotels', 'Hotels confirmed', 'ok');
  }

  const pending=db.prepare("SELECT service_type,description FROM other_services WHERE booking_id=? AND status='Pending'").all(b.id)
  if(pending.length)add('other','Pending services','warn',pending.map(x=>x.description||x.service_type).join(', '))
  // 7. Transport (a warning only: it is often arranged on the ground)
  if (needs.transport && !linked("transportation") && !withdrawn("transportation") && !db.prepare(`SELECT 1 FROM transportation WHERE booking_id = ? AND COALESCE(status, '') <> 'Cancelled' LIMIT 1`).get(b.id)) {
    add('transport', 'Transport', 'warn', 'No transport arranged.');
  }

  // 8. Group departure
  if (['Umrah', 'Hajj'].includes(b.booking_type) && needs.plan?.style!=='Individual' && !b.group_id) add('group', 'Group departure', 'warn', 'Not placed in a group departure.');

  // 9. Balance
  const due = bookingDossierService.outstanding(b.id).outstanding;
  if (due > 0.5) add('balance', 'Balance paid', 'blocker', `${due.toLocaleString()} still to be received.`);
  else add('balance', 'Balance paid', 'ok');

  const blockers = items.filter((i) => i.status === 'blocker').length;
  const warnings = items.filter((i) => i.status === 'warn').length;
  return { ...base, applicable: true, ready: blockers === 0, blockers, warnings, items, days_to_departure: daysUntil(b.departure_date) };
}

/** Sign the booking off as ready. With blockers open, a reason is required and is kept on the booking. */
function markReady(bookingId, { override_reason } = {}) {
  const db = getDb();
  const c = check(bookingId);
  if (!c.applicable) throw new Error('Only an open booking can be signed off as ready to travel.');
  const reason = (override_reason || '').trim();
  if (c.blockers > 0 && !reason) {
    const first = c.items.filter((i) => i.status === 'blocker').slice(0, 3).map((i) => `${i.label} (${i.detail})`).join('; ');
    throw new Error(`Not ready to travel: ${c.blockers} problem(s) open - ${first}. Fix them, or give a reason to sign off anyway.`);
  }
  db.transaction(() => {
    db.prepare(`UPDATE bookings SET ready_at = datetime('now'), ready_override_reason = ?, updated_at = datetime('now') WHERE id = ?`)
      .run(c.blockers > 0 ? reason : null, bookingId);
    db.prepare(`INSERT INTO audit_logs (action, record_type, record_id, description) VALUES ('Booking Ready', 'booking', ?, ?)`)
      .run(bookingId, c.blockers > 0 ? `Signed off ready to travel with ${c.blockers} open problem(s). Reason: ${reason}` : 'Signed off ready to travel');
  })();
  return { success: true };
}

function clearReady(bookingId) {
  const db = getDb();
  db.prepare(`UPDATE bookings SET ready_at = NULL, ready_override_reason = NULL, updated_at = datetime('now') WHERE id = ?`).run(bookingId);
  return { success: true };
}


/**
 * Per-person readiness for the Travellers panels: passport / visa / ticket, each complete | partial | missing (| na when it
 * does not apply to this booking). Built on check() so the passport and visa verdicts are exactly the departure gate's;
 * the lead customer (who is not a traveller row) is judged by the same rules.
 */
function memberSummary(bookingId) {
  const db = getDb();
  const b = db.prepare('SELECT * FROM bookings WHERE id = ?').get(bookingId);
  if (!b) throw new Error('Booking not found.');
  const needs=require('./travelRules')(b);
  if (b.status === 'Cancelled' || b.status === 'Completed') return { booking_id: b.id, applicable: false, members: [] };
  const c = check(bookingId);
  const item = (key) => c.items.find((i) => i.key === key);
  const travelEnd = b.return_date || b.departure_date;
  const must = travelEnd ? addMonths(travelEnd, wf.num('wf_passport_months')) : null;
  const today = new Date().toISOString().slice(0, 10);

  const lead = db.prepare('SELECT id, full_name, passport_number, passport_expiry_date FROM customers WHERE id = ?').get(b.customer_id);
  const travellers = travellersOf(db, bookingId);
  const visas = db.prepare("SELECT traveller_id, status FROM visa_applications WHERE booking_id = ? AND COALESCE(status,'')<>'Cancelled'").all(bookingId);
  const visaApplies = needs.visa || visas.length > 0;
  const flights = db.prepare(`SELECT id, ticket_number FROM flights WHERE booking_id = ? AND COALESCE(status, '') <> 'Cancelled'`).all(bookingId);

  const fromPassportItem = (it) => {
    if (!it) return { status: 'missing', detail: '' };
    if (it.status === 'ok') return { status: 'complete', detail: it.detail || '' };
    return { status: /No passport number/i.test(it.detail) ? 'missing' : 'partial', detail: it.detail || '' };
  };
  const leadPassport = () => {
    if (!lead || !lead.passport_number) return { status: 'missing', detail: 'No passport number recorded.' };
    if (!lead.passport_expiry_date) return { status: 'partial', detail: 'Passport expiry date not recorded.' };
    const need = must || today;
    if (lead.passport_expiry_date < need) return { status: 'partial', detail: lead.passport_expiry_date < today ? `Passport expired on ${lead.passport_expiry_date}.` : `Expires ${lead.passport_expiry_date}; needs to be valid until ${need}.` };
    return { status: 'complete', detail: `Valid until ${lead.passport_expiry_date}` };
  };
  const visaOf = (own) => {
    if (!visaApplies) return { status: 'na', detail: 'No visa needed for this booking' };
    if (own.some((v) => v.status === 'Approved')) return { status: 'complete', detail: 'Approved' };
    if (own.length) return { status: 'partial', detail: `Visa is ${own[own.length - 1].status}.` };
    return { status: 'missing', detail: 'No visa application yet.' };
  };
  const ticketOf = (personFlights) => {
    if (!flights.length) return { status: 'na', detail: 'No flight on this booking' };
    const n = personFlights.length;
    if (!n) return { status: 'missing', detail: 'Not on any flight' };
    const k = personFlights.filter((f) => f.ticketed).length;
    const detail = `${k} of ${flights.length} flight${flights.length === 1 ? '' : 's'} ticketed`;
    return { status: k === flights.length ? 'complete' : k === 0 ? 'missing' : 'partial', detail };
  };

  const ftRows = db.prepare(`SELECT flight_id, traveller_id, ticket_number FROM flight_travellers WHERE flight_id IN (${flights.map(() => '?').join(',') || 'NULL'})`).all(...flights.map((f) => f.id));
  const leadRows = db.prepare(`SELECT flight_id, on_flight, ticket_number FROM flight_lead_passengers WHERE flight_id IN (${flights.map(() => '?').join(',') || 'NULL'})`).all(...flights.map((f) => f.id));
  const legacyTicket = (f) => !ftRows.some((r) => r.flight_id === f.id) && !!f.ticket_number; // old flights: one ticket for the whole flight

  const members = [];
  if (lead) {
    const per = flights.map((f) => {
      const row = leadRows.find((r) => r.flight_id === f.id);
      if (row && !row.on_flight) return null;
      return { ticketed: !!(row && row.ticket_number) || legacyTicket(f) };
    }).filter(Boolean);
    members.push({
      key: 'lead', is_lead: true, name: lead.full_name, relationship: 'Lead (booking holder)',
      passport: needs.passport?leadPassport():{status:'na'}, visa: visaOf(visas.filter((v) => !v.traveller_id)), ticket: ticketOf(per)
    });
  }
  for (const t of travellers) {
    const per = flights.map((f) => {
      const row = ftRows.find((r) => r.flight_id === f.id && r.traveller_id === t.id);
      if (!row) return legacyTicket(f) ? { ticketed: true } : null;
      return { ticketed: !!row.ticket_number || (!!f.ticket_number && !ftRows.some((r) => r.flight_id === f.id && r.ticket_number)) };
    }).filter(Boolean);
    const vi = item(`visa:${t.id}`);
    members.push({
      key: `t${t.id}`, is_lead: false, traveller_id: t.id, name: t.full_name, relationship: t.relationship || 'Traveller',
      passport: !needs.passport?{status:'na'}:fromPassportItem(item(`passport:${t.id}`)),
      visa: !visaApplies ? { status: 'na', detail: 'No visa needed for this booking' }
        : vi ? { status: vi.status === 'ok' ? 'complete' : /No visa application/i.test(vi.detail) ? 'missing' : 'partial', detail: vi.detail || '' } : visaOf([]),
      ticket: ticketOf(per)
    });
  }
  const count = (k, st) => members.filter((m) => m[k].status === st).length;
  return {
    booking_id: b.id, applicable: true, members,
    totals: { passport: { complete: count('passport', 'complete'), partial: count('passport', 'partial'), missing: count('passport', 'missing') },
      visa: { complete: count('visa', 'complete'), partial: count('visa', 'partial'), missing: count('visa', 'missing') },
      ticket: { complete: count('ticket', 'complete'), partial: count('ticket', 'partial'), missing: count('ticket', 'missing') } }
  };
}

module.exports = { check, markReady, clearReady, addMonths, memberSummary };
