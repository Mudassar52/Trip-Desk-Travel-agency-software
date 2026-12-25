const { getDb } = require('../../src/database/db');
const settingsService = require('./settingsService');
const docLanguage = require('./documentLanguage');
const { formatMoney } = require('./moneyFormat');
const currencyService = require('./currencyService');
const { amountInWords } = require('./receiptService');
const { passengersOf, leadOf, travellersOf } = require('./bookingMembers');
const { VOUCHER_TYPES, TYPE_BY_KEY, renderVoucher } = require('./voucherDesign');

/**
 * Voucher Management (one page, ten voucher types).
 * It only READS the records the other screens already keep (bookings, flights, hotels, transport, visas, payments,
 * supplier payments, refunds, manual accounting entries) and prints them in one consistent premium layout. It never
 * writes to those records, so no balance, ledger or booking figure can change because a voucher was viewed or printed.
 * Voucher numbers are derived from the record id (UBV-00012), so the same record always prints the same number, and the
 * receipt / supplier-payment numbers (PAY-, SPAY-) stay the same as on the receipts printed from the Payments screens.
 */

const pad = (n) => String(n).padStart(5, '0');
const day = (d) => (d ? String(d).slice(0, 10) : null);
const safe = (s) => String(s || 'Voucher').replace(/[^\w]+/g, '_').slice(0, 60);
const money = (n) => formatMoney(n);
const joinNice = (arr, sep = ' · ') => arr.filter((x) => x !== null && x !== undefined && x !== '').join(sep);
const typeOf = (key) => { const t = TYPE_BY_KEY[key]; if (!t) throw new Error('Unknown voucher type.'); return t; };

function nightsBetween(a, b) {
  if (!a || !b) return null;
  const d = Math.round((Date.parse(String(b).slice(0, 10)) - Date.parse(String(a).slice(0, 10))) / 86400000);
  return Number.isFinite(d) && d >= 0 ? d : null;
}

function words(lang, amount) {
  const cur = currencyService.getCurrency();
  const en = `${amountInWords(amount)} (${cur})`;
  const ur = `${docLanguage.amountInWordsUrdu(amount)} (${cur})`;
  return lang === 'ur' ? ur : lang === 'both' ? `${en} / ${ur}` : en;
}

function accountName(db, type, id) {
  if (!type || !id) return null;
  const a = db.prepare(`SELECT account_name FROM ${type === 'Bank' ? 'bank_accounts' : 'cash_accounts'} WHERE id = ?`).get(id);
  return a ? `${type}: ${a.account_name}` : null;
}

// ---------------------------------------------------------------------------------------------------------------------
// Lists. Every source is a SELECT of the same eight columns, so one wrapper does search / dates / paging for all ten.
// ---------------------------------------------------------------------------------------------------------------------
const N = (prefix, col) => `'${prefix}-' || printf('%05d', ${col})`;
const SOURCES = {
  umrah: `SELECT bk.id AS id, ${N('UBV', 'bk.id')} AS number, bk.booking_date AS date, c.full_name AS party,
            bk.booking_code || ' · ' || COALESCE(bk.number_of_passengers, 1) || ' pax' || COALESCE(' · departs ' || substr(bk.departure_date, 1, 10), '') AS detail,
            NULL AS amount, bk.status AS status, bk.booking_code AS booking_code
          FROM bookings bk JOIN customers c ON c.id = bk.customer_id WHERE bk.booking_type = 'Umrah'`,
  hajj: `SELECT bk.id AS id, ${N('HBV', 'bk.id')} AS number, bk.booking_date AS date, c.full_name AS party,
            bk.booking_code || ' · ' || COALESCE(bk.number_of_passengers, 1) || ' pax' || COALESCE(' · departs ' || substr(bk.departure_date, 1, 10), '') AS detail,
            NULL AS amount, bk.status AS status, bk.booking_code AS booking_code
          FROM bookings bk JOIN customers c ON c.id = bk.customer_id WHERE bk.booking_type = 'Hajj'`,
  flight: `SELECT f.id AS id, ${N('FLV', 'f.id')} AS number, f.departure_date AS date, COALESCE(c.full_name, '—') AS party,
            COALESCE(f.airline, '') || ' ' || COALESCE(f.flight_number, '') || ' · ' || COALESCE(f.departure_airport, '?') || ' → ' || COALESCE(f.arrival_airport, '?') AS detail,
            NULL AS amount, f.status AS status, b.booking_code AS booking_code
          FROM flights f LEFT JOIN bookings b ON b.id = f.booking_id LEFT JOIN customers c ON c.id = b.customer_id`,
  hotel: `SELECT h.id AS id, ${N('HTV', 'h.id')} AS number, h.check_in AS date, COALESCE(c.full_name, '—') AS party,
            h.hotel_name || COALESCE(' · ' || h.city, '') || COALESCE(' · ' || substr(h.check_in, 1, 10) || ' to ' || substr(h.check_out, 1, 10), '') AS detail,
            NULL AS amount, COALESCE(h.status, 'Confirmed') AS status, b.booking_code AS booking_code
          FROM hotels h LEFT JOIN bookings b ON b.id = h.booking_id LEFT JOIN customers c ON c.id = b.customer_id`,
  transport: `SELECT t.id AS id, ${N('TRV', 't.id')} AS number, t.pickup_date AS date, COALESCE(c.full_name, '—') AS party,
            COALESCE(t.pickup_location, '?') || ' → ' || COALESCE(t.drop_location, '?') || COALESCE(' · ' || t.vehicle, '') AS detail,
            NULL AS amount, COALESCE(t.status, 'Scheduled') AS status, b.booking_code AS booking_code
          FROM transportation t LEFT JOIN bookings b ON b.id = t.booking_id LEFT JOIN customers c ON c.id = b.customer_id`,
  visa: `SELECT va.id AS id, ${N('VSV', 'va.id')} AS number, COALESCE(va.application_date, substr(va.created_at, 1, 10)) AS date,
            COALESCE(t.full_name, c.full_name) AS party,
            COALESCE(va.country, '') || COALESCE(' · ' || va.visa_type, '') || COALESCE(' · ' || va.application_number, '') AS detail,
            NULL AS amount, COALESCE(va.status, 'Documents Pending') AS status, b.booking_code AS booking_code
          FROM visa_applications va JOIN customers c ON c.id = va.customer_id
          LEFT JOIN travellers t ON t.id = va.traveller_id LEFT JOIN bookings b ON b.id = va.booking_id`,
  receipt: `SELECT p.id AS id, ${N('PAY', 'p.id')} AS number, p.payment_date AS date, c.full_name AS party,
            COALESCE(p.payment_method, '') || COALESCE(' · ' || p.reference, '') || COALESCE(' · ' || i.invoice_number, '') AS detail,
            p.amount AS amount, COALESCE(p.payment_type, 'Payment') AS status, b.booking_code AS booking_code
          FROM payments p JOIN customers c ON c.id = p.customer_id LEFT JOIN bookings b ON b.id = p.booking_id LEFT JOIN invoices i ON i.id = p.invoice_id
          WHERE p.payment_type <> 'Refund'`,
  payment: `SELECT sp.id AS id, ${N('SPAY', 'sp.id')} AS number, sp.payment_date AS date, s.name AS party,
            COALESCE(sp.payment_method, '') || COALESCE(' · ' || sp.reference, '') || COALESCE(' · ' || si.invoice_number, '') AS detail,
            sp.amount AS amount, 'Paid' AS status, b.booking_code AS booking_code
          FROM supplier_payments sp JOIN suppliers s ON s.id = sp.supplier_id LEFT JOIN bookings b ON b.id = sp.booking_id
          LEFT JOIN supplier_invoices si ON si.id = sp.supplier_invoice_id`,
  journal: `SELECT m.id AS id, ${N('JV', 'm.id')} AS number, m.entry_date AS date, m.account AS party,
            COALESCE(m.reference, '') AS detail,
            CASE WHEN m.debit > 0 THEN m.debit ELSE m.credit END AS amount, CASE WHEN m.is_reversal = 1 THEN 'Reversal' ELSE 'Posted' END AS status, b.booking_code AS booking_code
          FROM accounting_entries m LEFT JOIN bookings b ON b.id = m.booking_id`,
  // Refunds recorded in the Refunds screen, plus any refund payment that was entered straight on the Payments screen (no refunds row).
  refund: `SELECT 'r' || r.id AS id, ${N('RFV', 'r.id')} AS number, r.refund_date AS date, c.full_name AS party,
            COALESCE(r.reason, '') AS detail, r.refund_amount AS amount, 'Refunded' AS status, b.booking_code AS booking_code
          FROM refunds r JOIN customers c ON c.id = r.customer_id LEFT JOIN bookings b ON b.id = r.booking_id
          UNION ALL
          SELECT 'p' || p.id AS id, ${N('RFP', 'p.id')} AS number, p.payment_date AS date, c.full_name AS party,
            COALESCE(p.notes, p.reference, '') AS detail, p.amount AS amount, 'Refunded' AS status, b.booking_code AS booking_code
          FROM payments p JOIN customers c ON c.id = p.customer_id LEFT JOIN bookings b ON b.id = p.booking_id
          WHERE p.payment_type = 'Refund' AND p.id NOT IN (SELECT payment_id FROM refunds WHERE payment_id IS NOT NULL)`
};

function counts() {
  const db = getDb();
  const out = {};
  for (const t of VOUCHER_TYPES) out[t.key] = db.prepare(`SELECT COUNT(*) AS c FROM (${SOURCES[t.key]})`).get().c;
  return out;
}

function list({ type, search = '', dateFrom = null, dateTo = null, page = 1, pageSize = 15 } = {}) {
  typeOf(type);
  const db = getDb();
  const q = String(search || '').trim();
  const params = { q: q ? `%${q}%` : null, from: dateFrom || null, to: dateTo || null };
  const where = `WHERE (@q IS NULL OR party LIKE @q OR number LIKE @q OR COALESCE(booking_code, '') LIKE @q OR COALESCE(detail, '') LIKE @q)
    AND (@from IS NULL OR date(date) >= date(@from)) AND (@to IS NULL OR date(date) <= date(@to))`;
  const base = `(${SOURCES[type]})`;
  const total = db.prepare(`SELECT COUNT(*) AS c FROM ${base} ${where}`).get(params).c;
  const size = Math.min(100, Math.max(1, Number(pageSize) || 15));
  const pg = Math.max(1, Number(page) || 1);
  const rows = db.prepare(`SELECT * FROM ${base} ${where} ORDER BY date(date) DESC, number DESC LIMIT @limit OFFSET @offset`)
    .all({ ...params, limit: size, offset: (pg - 1) * size });
  return { rows, total, page: pg, pageSize: size };
}

// ---------------------------------------------------------------------------------------------------------------------
// Builders. Each returns { html, suggestedName }.
// ---------------------------------------------------------------------------------------------------------------------
const bookingTone = (s) => (['Confirmed', 'Completed', 'Approved', 'Ticketed', 'Issued', 'Paid'].includes(s) ? 'ok' : ['Cancelled', 'Rejected', 'Void', 'Expired'].includes(s) ? 'bad' : 'warn');

function requireBooking(db, id) {
  const b = db.prepare(
    `SELECT bk.*, c.full_name AS customer_name, c.name_urdu AS customer_name_urdu, c.phone AS customer_phone, c.cnic AS customer_cnic,
            c.passport_number AS customer_passport, c.passport_expiry_date AS customer_passport_expiry, c.nationality AS customer_nationality
     FROM bookings bk JOIN customers c ON c.id = bk.customer_id WHERE bk.id = ?`
  ).get(id);
  if (!b) throw new Error('Booking not found.');
  return b;
}

const nameFor = (lang, name, urdu) => (lang === 'en' || !urdu ? name : lang === 'ur' ? urdu : `${name} / ${urdu}`);

/** The holder + every other named traveller, one row each, the holder first (never listed twice). */
function peopleRows(db, booking) {
  const lead = leadOf(db, booking.id);
  const rows = [[lead ? lead.full_name : booking.customer_name, 'Lead (booking holder)', booking.customer_passport || '', day(booking.customer_passport_expiry) || '']];
  for (const t of travellersOf(db, booking.id)) rows.push([t.full_name, t.relationship || 'Traveller', t.passport_number || '', day(t.passport_expiry_date) || '']);
  return rows;
}

function packageNameFor(db, bk, kind) {
  if (bk.package_id) { const p = db.prepare('SELECT package_name FROM packages WHERE id = ?').get(bk.package_id); if (p && p.package_name) return p.package_name; }
  if (bk.package_snapshot) {
    try {
      const s = JSON.parse(bk.package_snapshot);
      const n = (s && (s.package_name || s.name || (s.package && (s.package.package_name || s.package.name)))) || null;
      if (n) return n;
    } catch (_) { /* a damaged snapshot only means no name */ }
  }
  if (bk.reference_id && bk.group_type == null) {
    const t = kind === 'Umrah' ? 'umrah_packages' : 'hajj_packages';
    const p = db.prepare(`SELECT package_name FROM ${t} WHERE id = ?`).get(bk.reference_id);
    if (p) return p.package_name;
  }
  return null;
}

function buildPilgrimBookingVoucher(kind, id, lang) {
  const db = getDb();
  const bk = requireBooking(db, id);
  if (bk.booking_type !== kind) throw new Error(`${kind} booking not found.`);
  const settings = settingsService.getAll();
  const key = kind.toLowerCase();
  const pkg = packageNameFor(db, bk, kind);
  let group = null;
  if (bk.group_type && bk.group_id) {
    const gt = String(bk.group_type).toLowerCase() === 'hajj' ? 'hajj_groups' : 'umrah_groups';
    group = db.prepare(`SELECT group_name, departure_date, return_date, leader_name, leader_phone FROM ${gt} WHERE id = ?`).get(bk.group_id) || null;
  }
  const dep = day(bk.departure_date) || (group && day(group.departure_date)) || null;
  const ret = day(bk.return_date) || (group && day(group.return_date)) || null;
  const n = nightsBetween(dep, ret);
  const people = peopleRows(db, bk);

  const hotels = db.prepare('SELECT * FROM hotels WHERE booking_id = ? ORDER BY check_in, id').all(id);
  const flights = db.prepare('SELECT * FROM flights WHERE booking_id = ? ORDER BY departure_date, departure_time, id').all(id);
  const visas = db.prepare('SELECT va.*, COALESCE(t.full_name, c.full_name) AS holder FROM visa_applications va JOIN customers c ON c.id = va.customer_id LEFT JOIN travellers t ON t.id = va.traveller_id WHERE va.booking_id = ? ORDER BY va.id').all(id);
  const transport = db.prepare('SELECT * FROM transportation WHERE booking_id = ? ORDER BY pickup_date, pickup_time, id').all(id);

  const total = Number(bk.total_price || 0); const paid = Number(bk.paid_amount || 0);
  const payStatus = total > 0 && paid >= total ? 'Fully Paid' : paid > 0 ? 'Partly Paid' : 'Unpaid';
  const cancelled = bk.status === 'Cancelled';

  const sections = [
    { title: 'Booking Details', icon: 'hash', rows: [
      ['Booking No.', bk.booking_code], ['Booking Date', day(bk.booking_date)], [`${kind} Package`, pkg], ['Group', group && group.group_name],
      ['Departure', dep], ['Return', ret], ['Duration', n !== null ? `${n} nights` : null], ['Passengers', bk.number_of_passengers || people.length],
      ['Group Leader', group && group.leader_name], ['Leader Phone', group && group.leader_phone], ['Payment Status', payStatus]
    ] },
    { title: kind === 'Hajj' ? 'Pilgrims' : 'Passengers', icon: 'users', table: { head: ['Name', 'Relationship', 'Passport No.', 'Passport Expiry'], rows: people } },
    { title: 'Accommodation', icon: 'bed', table: { head: ['City', 'Hotel', 'Check-in', 'Check-out', 'Nights', 'Room'],
      rows: hotels.map((h) => [h.city || h.location_type, h.hotel_name, day(h.check_in), day(h.check_out), h.number_of_nights, h.room_type]), empty: 'No hotel added to this booking yet.' } },
    { title: 'Flights', icon: 'plane', table: { head: ['Airline', 'Flight', 'Route', 'Departure', 'PNR'],
      rows: flights.map((f) => [f.airline, f.flight_number, `${f.departure_airport || '?'} → ${f.arrival_airport || '?'}`, joinNice([day(f.departure_date), f.departure_time], ' '), f.pnr]), empty: 'No flight added to this booking yet.' } },
    { title: 'Visa', icon: 'filecheck', table: { head: ['Name', 'Country / Type', 'Status', 'Application No.', 'Visa No.'],
      rows: visas.map((v) => [v.holder, joinNice([v.country, v.visa_type], ' / '), v.status, v.application_number, v.visa_number]), empty: 'No visa application on this booking yet.' } }
  ];
  if (transport.length) {
    sections.push({ title: 'Transport', icon: 'car', table: { head: ['Date', 'Pickup', 'Drop', 'Vehicle'],
      rows: transport.map((t) => [joinNice([day(t.pickup_date), t.pickup_time], ' '), t.pickup_location, t.drop_location, t.vehicle]) } });
  }

  const html = renderVoucher({
    type: key, lang, settings, number: `${kind === 'Umrah' ? 'UBV' : 'HBV'}-${pad(bk.id)}`, date: day(bk.booking_date), status: bk.status, statusTone: bookingTone(bk.status),
    reference: ['Booking No.', bk.booking_code],
    party: { label: kind === 'Hajj' ? 'Lead Pilgrim' : 'Lead Passenger', name: nameFor(lang, bk.customer_name, bk.customer_name_urdu), icon: 'user',
      lines: [bk.customer_phone && `Phone: ${bk.customer_phone}`, bk.customer_cnic && `CNIC: ${bk.customer_cnic}`, bk.customer_passport && `Passport: ${bk.customer_passport}`] },
    sections,
    notice: cancelled ? 'This booking is CANCELLED. This voucher is not valid for travel.' : 'Please carry this voucher with your passport, visa and tickets. It is not a financial invoice.',
    signatures: ['Customer signature', 'Authorised by']
  });
  return { html, suggestedName: `${kind}-Booking-Voucher-${bk.booking_code}.pdf` };
}

function usesLocalDocuments(db, bookingId) {
  if (!bookingId) return false;
  const b = db.prepare('SELECT booking_type, package_snapshot, manual_travel_region, group_id FROM bookings WHERE id=?').get(bookingId);
  return !!b && !require('./travelRules')(b).passport;
}

function buildFlightVoucher(id, lang) {
  const db = getDb();
  const f = db.prepare('SELECT f.*, b.booking_code, c.full_name AS customer_name, c.phone AS customer_phone FROM flights f LEFT JOIN bookings b ON b.id = f.booking_id LEFT JOIN customers c ON c.id = b.customer_id WHERE f.id = ?').get(id);
  if (!f) throw new Error('Flight not found.');
  const settings = settingsService.getAll();
  // Passengers: per-passenger tickets when they exist, else the flight's own passenger lists, else the booking holder.
  let pax = db.prepare("SELECT passenger_name AS name, ticket_no AS ticket, NULL AS seat, baggage FROM tickets WHERE flight_id = ? AND status NOT IN ('Void', 'Refunded', 'Reissued') ORDER BY id").all(id);
  if (pax.length === 0) {
    const lead = db.prepare('SELECT c.full_name AS name, lp.ticket_number AS ticket, lp.seat, lp.baggage FROM flight_lead_passengers lp JOIN flights fl ON fl.id = lp.flight_id JOIN bookings b ON b.id = fl.booking_id JOIN customers c ON c.id = b.customer_id WHERE lp.flight_id = ? AND lp.on_flight = 1').all(id);
    const extra = db.prepare('SELECT c.full_name AS name, NULL AS ticket, NULL AS seat, NULL AS baggage FROM flight_passengers fp JOIN customers c ON c.id = fp.customer_id WHERE fp.flight_id = ? ORDER BY fp.id').all(id);
    const fam = db.prepare('SELECT t.full_name AS name, ft.ticket_number AS ticket, ft.seat, ft.baggage FROM flight_travellers ft JOIN travellers t ON t.id = ft.traveller_id WHERE ft.flight_id = ? ORDER BY ft.id').all(id);
    pax = [...lead, ...extra, ...fam];
  }
  if (pax.length === 0 && f.customer_name) pax = [{ name: f.customer_name, ticket: f.ticket_number, seat: f.seat, baggage: f.baggage }];
  const html = renderVoucher({
    type: 'flight', lang, settings, number: `FLV-${pad(f.id)}`, date: day(f.departure_date), status: f.status, statusTone: bookingTone(f.status),
    reference: f.pnr ? ['PNR', f.pnr] : f.booking_code ? ['Booking No.', f.booking_code] : null,
    party: { label: 'Booked For', name: f.customer_name || (pax[0] && pax[0].name) || '—', icon: 'user', lines: [f.customer_phone && `Phone: ${f.customer_phone}`, f.booking_code && `Booking: ${f.booking_code}`] },
    sections: [
      { title: 'Flight Details', icon: 'plane', rows: [['Airline', f.airline], ['Flight No.', f.flight_number], ['PNR', f.pnr], ['Ticket No.', f.ticket_number], ['Class', f.class], ['Fare Type', f.fare_type],
        ['Aircraft', f.aircraft_type], ['Baggage', f.baggage_checked_kg ? `${f.baggage_checked_kg} kg` : f.baggage], ['Cabin Baggage', f.baggage_cabin_kg ? `${f.baggage_cabin_kg} kg` : null], ['Meal', f.meal]] },
      { title: 'Route & Timing', icon: 'pin', rows: [['From', joinNice([f.departure_airport, f.departure_terminal && `Terminal ${f.departure_terminal}`], ' · ')], ['To', joinNice([f.arrival_airport, f.arrival_terminal && `Terminal ${f.arrival_terminal}`], ' · ')],
        ['Departure Date', day(f.departure_date)], ['Departure Time', f.departure_time], ['Arrival Date', day(f.arrival_date)], ['Arrival Time', f.arrival_time],
        ['Stops', f.stops ? `${f.stops}${f.layover_airport ? ` (via ${f.layover_airport})` : ''}` : null]] },
      { title: 'Passengers', icon: 'users', table: { head: ['#', 'Passenger', 'Ticket No.', 'Seat', 'Baggage'], rows: pax.map((p, i) => [i + 1, p.name, p.ticket, p.seat, p.baggage]), empty: 'No passengers recorded.' } },
      ...(f.notes ? [{ title: 'Notes', icon: 'note', html: `<div class="v">${require('./templateEngine').escapeHtml(f.notes)}</div>` }] : [])
    ],
    notice: usesLocalDocuments(db, f.booking_id) ? 'Carry identification and check your airline’s check-in deadline.' : 'Please reach the airport at least 3 hours before departure and carry your passport. Check-in closes 60 minutes before departure.',
    signatures: ['Issued by']
  });
  return { html, suggestedName: `Flight-Voucher-${safe(f.pnr || f.flight_number || f.id)}.pdf` };
}

function buildHotelVoucher(id, lang) {
  const db = getDb();
  const h = db.prepare('SELECT h.*, b.booking_code, c.full_name AS customer_name, c.name_urdu AS customer_name_urdu, c.phone AS customer_phone FROM hotels h LEFT JOIN bookings b ON b.id = h.booking_id LEFT JOIN customers c ON c.id = b.customer_id WHERE h.id = ?').get(id);
  if (!h) throw new Error('Hotel record not found.');
  const settings = settingsService.getAll();
  const local = usesLocalDocuments(db, h.booking_id);
  let guests = [];
  try { guests = require('./hotelService').guests.list(id).guests.filter((g) => g.selected); } catch (_) { guests = []; }
  const nights = h.number_of_nights || nightsBetween(h.check_in, h.check_out);
  const html = renderVoucher({
    type: 'hotel', lang, settings, number: `HTV-${pad(h.id)}`, date: day(h.check_in), status: h.status || 'Confirmed', statusTone: bookingTone(h.status || 'Confirmed'),
    reference: h.confirmation_number || h.booking_reference ? ['Confirmation No.', h.confirmation_number || h.booking_reference] : h.booking_code ? ['Booking No.', h.booking_code] : null,
    party: { label: 'Guest', name: nameFor(lang, h.customer_name || (guests[0] && guests[0].name) || '—', h.customer_name_urdu), icon: 'user', lines: [h.customer_phone && `Phone: ${h.customer_phone}`, h.booking_code && `Booking: ${h.booking_code}`] },
    sections: [
      { title: 'Hotel Details', icon: 'building', wide: ['Address'], rows: [['Hotel Name', h.hotel_name], ['Location', joinNice([h.city, h.country], ', ')], ['Makkah / Madinah', h.location_type], ['Contact', h.contact], ['Address', h.address]] },
      { title: 'Stay Details', icon: 'calendar', rows: [['Check-in', day(h.check_in)], ['Check-out', day(h.check_out)], ['Nights', nights], ['Room Type', h.room_type], ['Number of Rooms', h.number_of_rooms], ['Bed Type', h.bed_type],
        ['Meal Plan', h.meal_plan], ['Room Number', h.room_number], ['Number of Guests', h.number_of_guests || (guests.length || null)]] },
      { title: 'Guests', icon: 'users', table: { head: ['#', 'Guest', 'Relationship', ...(local ? [] : ['Passport No.']), 'Room'], rows: guests.map((g, i) => [i + 1, g.name, g.relationship, ...(local ? [] : [g.passport_number]), g.room_number]), empty: 'Guest list not saved - the booking holder is the guest.' } },
      ...(h.notes ? [{ title: 'Special Instructions', icon: 'note', html: `<div class="v">${require('./templateEngine').escapeHtml(h.notes)}</div>` }] : [])
    ],
    notice: 'Please present this voucher at check-in. Rates and payment are settled directly with the agency, not the hotel.',
    signatures: ['Issued by']
  });
  return { html, suggestedName: `Hotel-Voucher-${safe(h.hotel_name)}-${h.id}.pdf` };
}

function buildTransportVoucher(id, lang) {
  const db = getDb();
  const t = db.prepare('SELECT t.*, b.booking_code, c.full_name AS customer_name, c.name_urdu AS customer_name_urdu, c.phone AS customer_phone FROM transportation t LEFT JOIN bookings b ON b.id = t.booking_id LEFT JOIN customers c ON c.id = b.customer_id WHERE t.id = ?').get(id);
  if (!t) throw new Error('Transport record not found.');
  const settings = settingsService.getAll();
  const local = usesLocalDocuments(db, t.booking_id);
  let members = [];
  try { members = require('./transportationService').members.list(id).members.filter((m) => m.selected); } catch (_) { members = []; }
  const html = renderVoucher({
    type: 'transport', lang, settings, number: `TRV-${pad(t.id)}`, date: day(t.pickup_date), status: t.status || 'Scheduled', statusTone: bookingTone(t.status || 'Scheduled'),
    reference: t.booking_code ? ['Booking No.', t.booking_code] : null,
    party: { label: 'Passenger', name: nameFor(lang, t.customer_name || (members[0] && members[0].name) || '—', t.customer_name_urdu), icon: 'user', lines: [t.customer_phone && `Phone: ${t.customer_phone}`, t.booking_code && `Booking: ${t.booking_code}`] },
    sections: [
      { title: 'Vehicle & Driver', icon: 'car', rows: [['Service Type', t.transport_type], ['Vehicle', t.vehicle], ['Vehicle Number', t.vehicle_number], ['Driver', t.driver], ['Driver Phone', t.driver_phone]] },
      { title: 'Pickup & Drop', icon: 'pin', rows: [['Pickup Location', t.pickup_location], ['Drop Location', t.drop_location], ['Pickup Date', day(t.pickup_date)], ['Pickup Time', t.pickup_time]] },
      { title: 'Passengers', icon: 'users', table: { head: ['#', 'Name', 'Relationship', ...(local ? [] : ['Passport No.'])], rows: members.map((m, i) => [i + 1, m.name, m.relationship, ...(local ? [] : [m.passport_number])]), empty: 'Passenger list not saved - the booking holder is the passenger.' } },
      ...(t.notes ? [{ title: 'Special Instructions', icon: 'note', html: `<div class="v">${require('./templateEngine').escapeHtml(t.notes)}</div>` }] : [])
    ],
    notice: 'Please present this voucher to the driver / transport company on arrival.',
    signatures: ['Issued by']
  });
  return { html, suggestedName: `Transport-Voucher-${t.id}.pdf` };
}

function buildVisaVoucher(id, lang) {
  const db = getDb();
  const v = db.prepare(
    `SELECT va.*, c.full_name AS customer_name, c.name_urdu AS customer_name_urdu, c.phone AS customer_phone, c.passport_number AS customer_passport,
            t.full_name AS traveller_name, t.passport_number AS traveller_passport, b.booking_code
       FROM visa_applications va JOIN customers c ON c.id = va.customer_id LEFT JOIN travellers t ON t.id = va.traveller_id LEFT JOIN bookings b ON b.id = va.booking_id WHERE va.id = ?`
  ).get(id);
  if (!v) throw new Error('Visa application not found.');
  const settings = settingsService.getAll();
  const holder = v.traveller_name || v.customer_name;
  const passport = v.passport_number || v.traveller_passport || v.customer_passport;
  const approved = v.status === 'Approved';
  const html = renderVoucher({
    type: 'visa', lang, settings, number: `VSV-${pad(v.id)}`, date: day(v.application_date) || day(v.created_at), status: v.status, statusTone: bookingTone(v.status),
    reference: v.application_number ? ['Application No.', v.application_number] : v.booking_code ? ['Booking No.', v.booking_code] : null,
    party: { label: 'Passenger', name: nameFor(lang, holder, v.traveller_name ? null : v.customer_name_urdu), icon: 'user', lines: [passport && `Passport: ${passport}`, v.customer_phone && `Phone: ${v.customer_phone}`] },
    sections: [
      { title: 'Visa Details', icon: 'filecheck', rows: [['Country', v.country], ['Visa Type', v.visa_type], ['Passport No.', passport], ['Application No.', v.application_number], ['Visa No.', v.visa_number], ['Status', v.status], ['Booking No.', v.booking_code]] },
      { title: 'Processing Dates', icon: 'clock', rows: [['Applied On', day(v.application_date)], ['Submitted On', day(v.submission_date)], ['Approved On', day(v.approval_date)], ['Issued On', day(v.issue_date)], ['Expires On', day(v.expiry_date)], ['Rejection Reason', v.rejection_reason]] },
      ...(v.notes ? [{ title: 'Notes', icon: 'note', html: `<div class="v">${require('./templateEngine').escapeHtml(v.notes)}</div>` }] : [])
    ],
    notice: approved ? 'Please keep this slip with your passport. It does not replace the visa itself.' : `This is a processing status slip, not a visa. The visa has not been approved yet (status: ${v.status}).`,
    signatures: ['Issued by']
  });
  return { html, suggestedName: `Visa-Voucher-${safe(holder)}-${v.id}.pdf` };
}

function buildReceiptVoucher(id, lang) {
  const db = getDb();
  const p = db.prepare(
    `SELECT p.*, c.full_name AS customer_name, c.name_urdu AS customer_name_urdu, c.phone AS customer_phone, i.invoice_number, i.total AS invoice_total, i.remaining_amount AS invoice_remaining, b.booking_code
       FROM payments p JOIN customers c ON c.id = p.customer_id LEFT JOIN invoices i ON i.id = p.invoice_id LEFT JOIN bookings b ON b.id = p.booking_id WHERE p.id = ?`
  ).get(id);
  if (!p) throw new Error('Payment not found.');
  if (p.payment_type === 'Refund') throw new Error('That payment is a refund - open it under Refund Voucher.');
  const settings = settingsService.getAll();
  const L = (s) => docLanguage.label(docLanguage.normLang(lang), s);
  const number = `PAY-${pad(p.id)}`;
  const html = renderVoucher({
    type: 'receipt', lang, settings, number, date: day(p.payment_date), status: p.payment_type, statusTone: 'ok',
    party: { label: 'Received From', name: nameFor(lang, p.customer_name, p.customer_name_urdu), icon: 'user', lines: [p.customer_phone && `Phone: ${p.customer_phone}`] },
    amount: { label: 'Amount Received', value: money(p.amount), words: words(lang, p.amount) },
    sections: [{ title: 'Payment Details', icon: 'wallet', rows: [
      ['Payment Method', p.payment_method ? L(p.payment_method) : null], ['Account', accountName(db, p.account_type, p.account_id)], ['Reference / Cheque No.', p.reference], ['Payment Type', p.payment_type ? L(p.payment_type) : null],
      ['Against Invoice', p.invoice_number], ['Booking', p.booking_code], ['Invoice Total', p.invoice_number ? money(p.invoice_total) : null], ['Balance Remaining', p.invoice_number ? money(p.invoice_remaining) : null], ['Notes', p.notes]
    ], wide: ['Notes'] }],
    signatures: ['Received by (signature)', 'Customer signature']
  });
  return { html, suggestedName: `${number}-${safe(p.customer_name)}.pdf` };
}

function buildPaymentVoucher(id, lang) {
  const db = getDb();
  const p = db.prepare(
    `SELECT sp.*, s.name AS supplier_name, s.phone AS supplier_phone, s.service_type AS supplier_type, si.invoice_number AS bill_number, si.total AS bill_total, si.remaining_amount AS bill_remaining, b.booking_code
       FROM supplier_payments sp JOIN suppliers s ON s.id = sp.supplier_id LEFT JOIN supplier_invoices si ON si.id = sp.supplier_invoice_id LEFT JOIN bookings b ON b.id = sp.booking_id WHERE sp.id = ?`
  ).get(id);
  if (!p) throw new Error('Supplier payment not found.');
  const settings = settingsService.getAll();
  const L = (s) => docLanguage.label(docLanguage.normLang(lang), s);
  const number = `SPAY-${pad(p.id)}`;
  const html = renderVoucher({
    type: 'payment', lang, settings, number, date: day(p.payment_date), status: 'Paid', statusTone: 'ok',
    party: { label: 'Paid To', name: p.supplier_name, icon: 'building', lines: [p.supplier_type, p.supplier_phone && `Phone: ${p.supplier_phone}`] },
    amount: { label: 'Amount Paid', value: money(p.amount), words: words(lang, p.amount) },
    sections: [{ title: 'Payment Details', icon: 'wallet', rows: [
      ['Payment Method', p.payment_method ? L(p.payment_method) : null], ['Account', accountName(db, p.account_type, p.account_id)], ['Reference / Cheque No.', p.reference],
      ['Against Supplier Bill', p.bill_number], ['Booking', p.booking_code], ['Bill Total', p.bill_number ? money(p.bill_total) : null], ['Balance Remaining', p.bill_number ? money(p.bill_remaining) : null], ['Notes', p.notes]
    ], wide: ['Notes'] }],
    signatures: ['Prepared by', 'Approved by', 'Received by (supplier)']
  });
  return { html, suggestedName: `${number}-${safe(p.supplier_name)}.pdf` };
}

function buildJournalVoucher(id, lang) {
  const db = getDb();
  const m = db.prepare(
    `SELECT m.*, b.booking_code, c.full_name AS customer_name, s.name AS supplier_name, u.full_name AS created_by_name
       FROM accounting_entries m LEFT JOIN bookings b ON b.id = m.booking_id LEFT JOIN customers c ON c.id = m.customer_id LEFT JOIN suppliers s ON s.id = m.supplier_id LEFT JOIN users u ON u.id = m.created_by WHERE m.id = ?`
  ).get(id);
  if (!m) throw new Error('Journal entry not found.');
  const settings = settingsService.getAll();
  const gl = m.counter_account ? db.prepare('SELECT name FROM gl_accounts WHERE code = ?').get(m.counter_account) : null;
  const counter = gl ? `${gl.name} (${m.counter_account})` : 'Suspense Account';
  const dr = Number(m.debit || 0); const cr = Number(m.credit || 0);
  const amt = dr > 0 ? dr : cr;
  // The entry is one-sided on the named account; the balancing account takes the opposite side - the same way the General Ledger books it.
  const lines = [[m.account, dr > 0 ? money(dr) : '', cr > 0 ? money(cr) : ''], [counter, cr > 0 ? money(cr) : '', dr > 0 ? money(dr) : '']];
  const rev = m.is_reversal ? db.prepare('SELECT id FROM accounting_entries WHERE id = ?').get(m.reversed_entry_id) : null;
  const reversedBy = !m.is_reversal ? db.prepare('SELECT id FROM accounting_entries WHERE reversed_entry_id = ?').get(m.id) : null;
  const details = [['Posted By', m.created_by_name], ['Reversal Of', rev ? `ACC-${rev.id}` : null], ['Reversed By', reversedBy ? `ACC-${reversedBy.id}` : null]].filter(([, v]) => v);
  const html = renderVoucher({
    type: 'journal', lang, settings, number: `JV-${pad(m.id)}`, date: day(m.entry_date), status: m.is_reversal ? 'Reversal' : reversedBy ? 'Reversed' : 'Posted', statusTone: m.is_reversal || reversedBy ? 'warn' : 'ok',
    reference: ['Ledger Ref.', `ACC-${m.id}`],
    party: { label: 'Narration', name: m.reference || m.account, icon: 'book', lines: [m.booking_code && `Booking: ${m.booking_code}`, m.customer_name && `Customer: ${m.customer_name}`, m.supplier_name && `Supplier: ${m.supplier_name}`] },
    sections: [
      { title: 'Journal Entry', icon: 'scale', table: { head: ['Account', 'Debit', 'Credit'], align: ['', 'right', 'right'], totalRow: true, rows: [...lines, ['Total', money(amt), money(amt)]] } },
      ...(details.length ? [{ title: 'Entry Details', icon: 'info', rows: details }] : [])
    ],
    notice: 'A journal voucher records an accounting adjustment with no direct cash or bank movement. Posted entries are never deleted - a correction is made by a reversal entry.',
    signatures: ['Prepared by', 'Checked by', 'Approved by']
  });
  return { html, suggestedName: `JV-${pad(m.id)}.pdf` };
}

function buildRefundVoucher(rawId, lang) {
  const db = getDb();
  const key = String(rawId);
  const isPayment = key.startsWith('p');
  const num = Number(key.replace(/^[rp]/, ''));
  if (!Number.isInteger(num) || num <= 0) throw new Error('Refund not found.');
  let r;
  let number;
  let payRef = null;
  if (!isPayment) {
    r = db.prepare(
      `SELECT r.*, c.full_name AS customer_name, c.name_urdu AS customer_name_urdu, c.phone AS customer_phone, b.booking_code, i.invoice_number
         FROM refunds r JOIN customers c ON c.id = r.customer_id LEFT JOIN bookings b ON b.id = r.booking_id LEFT JOIN invoices i ON i.id = r.invoice_id WHERE r.id = ?`
    ).get(num);
    if (!r) throw new Error('Refund not found.');
    number = `RFV-${pad(r.id)}`;
    if (r.payment_id) payRef = db.prepare('SELECT reference FROM payments WHERE id = ?').get(r.payment_id);
    r = { ...r, amount: r.refund_amount, date: r.refund_date, refRef: payRef && payRef.reference, payId: r.payment_id };
  } else {
    r = db.prepare(
      `SELECT p.*, c.full_name AS customer_name, c.name_urdu AS customer_name_urdu, c.phone AS customer_phone, b.booking_code, i.invoice_number
         FROM payments p JOIN customers c ON c.id = p.customer_id LEFT JOIN bookings b ON b.id = p.booking_id LEFT JOIN invoices i ON i.id = p.invoice_id WHERE p.id = ? AND p.payment_type = 'Refund'`
    ).get(num);
    if (!r) throw new Error('Refund not found.');
    number = `RFP-${pad(r.id)}`;
    r = { ...r, date: r.payment_date, reason: r.notes, refRef: r.reference, payId: r.id };
  }
  const settings = settingsService.getAll();
  const L = (s) => docLanguage.label(docLanguage.normLang(lang), s);
  // A refund that comes out of a cancellation carries the whole calculation: what was booked, paid, kept, and what is still to come.
  const can = r.booking_id ? require('./cancellationReportService').latestForBooking(r.booking_id) : null;
  const cancellationSection = can ? [{ title: 'Cancellation Statement', icon: 'undo', rows: [
    ['Cancellation No.', `CAN-${pad(can.id)}`], ['Original Booking Amount', money(can.booking_amount)], ['Total Amount Paid', money(can.customer_paid)],
    ['Agency Cancellation Fee', money(can.agency_fee)], ['Supplier Charges Kept', money(Math.max(can.total_deductions - can.agency_fee, 0))], ['Total Charges Kept', money(can.total_deductions)],
    ['Total Refund Due', money(can.refund_due)], ['This Refund', money(r.amount)], ['Total Refunded So Far', money(can.refund_paid)], ['Remaining Refund', money(can.refund_remaining)]
  ] }] : [];
  const html = renderVoucher({
    type: 'refund', lang, settings, number, date: day(r.date), status: 'Refunded', statusTone: 'warn',
    reference: r.booking_code ? ['Booking No.', r.booking_code] : null,
    party: { label: 'Refunded To', name: nameFor(lang, r.customer_name, r.customer_name_urdu), icon: 'user', lines: [r.customer_phone && `Phone: ${r.customer_phone}`] },
    amount: { label: 'Refund Amount', value: money(r.amount), words: words(lang, r.amount) },
    sections: [{ title: 'Refund Details', icon: 'undo', wide: ['Reason'], rows: [
      ['Reason', r.reason], ['Refund Date', day(r.date)], ['Payment Method', r.payment_method ? L(r.payment_method) : null], ['Account', accountName(db, r.account_type, r.account_id)],
      ['Refund Reference', r.refRef || (r.payId ? `PAY-${pad(r.payId)}` : null)], ['Payment Record', r.payId ? `PAY-${pad(r.payId)}` : null], ['Against Invoice', r.invoice_number], ['Booking', r.booking_code], ['Notes', r.notes && r.notes !== r.reason ? r.notes : null]
    ] }, ...cancellationSection],
    notice: 'This voucher confirms that the amount above was returned to the customer. Keep it with the cancelled booking file.',
    signatures: ['Customer signature', 'Authorised by']
  });
  return { html, suggestedName: `${number}-${safe(r.customer_name)}.pdf` };
}

const BUILDERS = {
  umrah: (id, lang) => buildPilgrimBookingVoucher('Umrah', id, lang),
  hajj: (id, lang) => buildPilgrimBookingVoucher('Hajj', id, lang),
  flight: buildFlightVoucher, hotel: buildHotelVoucher, transport: buildTransportVoucher, visa: buildVisaVoucher,
  receipt: buildReceiptVoucher, payment: buildPaymentVoucher, journal: buildJournalVoucher, refund: buildRefundVoucher
};

/** The printable voucher of one record. `lang` = 'en' | 'ur' | 'both'. */
function build(type, id, lang = 'en') {
  typeOf(type);
  return BUILDERS[type](id, docLanguage.normLang(lang));
}

const types = () => VOUCHER_TYPES.map(({ key, label, short, accent, module, group, desc, descUr }) => ({ key, label, short, accent, module, group, desc, descUr }));

module.exports = { types, counts, list, build, TYPE_MODULE: Object.fromEntries(VOUCHER_TYPES.map((t) => [t.key, t.module])) };
