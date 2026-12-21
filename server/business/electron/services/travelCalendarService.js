/**
 * Travel Calendar (operations calendar).
 *
 * Nothing here is stored twice. Every event is read live from the table that owns it:
 *   flights, hotels (check-in / check-out), transportation, umrah_groups / hajj_groups (departure / return),
 *   visa deadlines + visa expiry, passport expiry, customer invoices due, supplier invoices due, follow-ups,
 *   tasks and the other deadlines.
 * So changing a flight date, a hotel date or cancelling a booking changes the calendar by itself, and an event can never be
 * duplicated by the calendar. The only table this feature owns is `calendar_events`, which holds MANUAL events/reminders a
 * person types in (nothing else in the app has a time of day, a category and an end date together).
 *
 * "Reschedule" and "change status" on a generated event write to the SOURCE record through the same service the screens use.
 *
 * Dates are plain calendar dates (YYYY-MM-DD) and times are the wall-clock time printed on the ticket/voucher; flights also show
 * the airport's UTC offset. "Today" is the computer's local date (not UTC), so a remaining-days count never flips at the wrong hour.
 */
const { getDb } = require('../../src/database/db');
const flightTime = require('./flightTime');
const documentCurrency = require('./documentCurrency');

const CATEGORY_KEYS = [
  'flight', 'hotel_checkin', 'hotel_checkout', 'transport', 'umrah_departure', 'umrah_return', 'hajj_departure', 'hajj_return',
  'visa_deadline', 'passport_expiry', 'customer_payment', 'supplier_payment', 'follow_up', 'general'
];
const DEADLINE_LIKE = new Set(['visa_deadline', 'passport_expiry', 'customer_payment', 'supplier_payment', 'follow_up', 'general']);
const MANUAL_STATUSES = ['Scheduled', 'Completed', 'Cancelled'];
const PRIORITIES = ['Low', 'Medium', 'High'];
const STATUS_FILTERS = ['Scheduled', 'Completed', 'Overdue', 'Cancelled'];
const OPEN_BOOKING = "NOT IN ('Cancelled', 'Completed')";

// ---------------------------------------------------------------------------------------------------------------------
// small helpers
// ---------------------------------------------------------------------------------------------------------------------
const pad = (n) => String(n).padStart(2, '0');
const isDate = (s) => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(`${s}T00:00:00Z`)) && new Date(`${s}T00:00:00Z`).toISOString().slice(0, 10) === s;
const day = (v) => (v ? String(v).slice(0, 10) : null);
function hhmm(v) {
  if (v === undefined || v === null || v === '') return null;
  const m = String(v).match(/(\d{1,2}):(\d{2})/);
  return m ? `${pad(Number(m[1]))}:${m[2]}` : null;
}
function localToday() { const d = new Date(); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; }
function addDays(iso, n) {
  const [y, m, d] = iso.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
}
function daysBetween(a, b) { return Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86400000); }
// Intl formatters are expensive to construct (toLocaleDateString/toLocaleString build a new one on every call: 56% of all CPU time in
// reminders() at ~5,000 events). One shared instance formats identically; results are also memoised per date string.
const DATE_FORMAT = new Intl.DateTimeFormat('en-GB', { timeZone: 'UTC', weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' });
const fmtDateCache = new Map();
function fmtDate(iso) {
  if (!iso) return '';
  let out = fmtDateCache.get(iso);
  if (out === undefined) {
    out = DATE_FORMAT.format(new Date(`${iso}T00:00:00Z`));
    if (fmtDateCache.size > 5000) fmtDateCache.clear();
    fmtDateCache.set(iso, out);
  }
  return out;
}
const AMOUNT_FORMAT = new Intl.NumberFormat('en-GB', { maximumFractionDigits: 2 });
function fmtOffset(h) {
  if (h === null || h === undefined) return '';
  const sign = h < 0 ? '-' : '+';
  const a = Math.abs(h); const whole = Math.floor(a); const mins = Math.round((a - whole) * 60);
  return `UTC${sign}${whole}${mins ? `:${pad(mins)}` : ''}`;
}
/** "Fri, 20 Nov 2026, 14:30 · LHE (UTC+5)" - the time is local at that airport. */
function flightStamp(date, time, airport) {
  if (!date) return 'Not set';
  const code = airport ? flightTime.airportCode(airport) : '';
  const off = airport ? fmtOffset(flightTime.utcOffsetHours(airport, date)) : '';
  const where = [code, off && `(${off})`].filter(Boolean).join(' ');
  return `${fmtDate(date)}${time ? `, ${hhmm(time)}` : ''}${where ? ` · ${where}` : ''}`;
}
function money(amount, currency) {
  const cur = currency || (() => { try { return documentCurrency.baseCurrency(); } catch (_) { return ''; } })();
  return `${cur ? `${cur} ` : ''}${AMOUNT_FORMAT.format(Number(amount || 0))}`;
}
const present = (...parts) => parts.filter((p) => p !== null && p !== undefined && String(p).trim() !== '').join(' · ');
const norm = (s) => String(s || '').trim().toLowerCase().replace(/\s+/g, ' ');

function parseKey(key) {
  const parts = String(key || '').split(':');
  return { src: parts[0], a: parts[1], b: parts[2], id: Number(parts[parts.length - 1]), raw: String(key || '') };
}
function currentUserId() {
  try { const u = require('./sessionService').current(); return u ? u.id : null; } catch (_) { return null; }
}
function audit(action, type, id, description) {
  getDb().prepare('INSERT INTO audit_logs (action, record_type, record_id, description) VALUES (?, ?, ?, ?)').run(action, type, id, description);
}

/** The WHERE for a source table: the date range for a normal read, or one id when a single event is being looked up. */
function where(r, only, col, idCol) {
  if (only) return { sql: `${idCol} = @only`, params: { only: only.id } };
  return { sql: `${col} >= @from AND ${col} < @toX`, params: { from: r.from, toX: r.toX } };
}

function bookingCtx(row) {
  return {
    bookingId: row.booking_id || null,
    bookingCode: row.booking_code || null,
    bookingStatus: row.booking_status || null,
    customerId: row.customer_id || null,
    customerName: row.customer_name || null,
    destination: row.destination || null,
    agentIds: [row.sales_agent_id, row.operations_agent_id].filter(Boolean)
  };
}
const BOOKING_COLS = 'b.booking_code, b.status AS booking_status, b.customer_id, b.destination, b.sales_agent_id, b.operations_agent_id, c.full_name AS customer_name';

function linksFor({ bookingId, customerId, page }) {
  const links = [];
  if (bookingId) links.push({ label: 'Open Booking', path: `/bookings/${bookingId}/360` });
  if (customerId) links.push({ label: 'Open Customer', path: `/customers/${customerId}/360` });
  if (page) links.push(page);
  return links;
}

/** Fills the defaults every event has, so each builder only states what is specific to it. */
function mk(o) {
  const e = {
    manual: false, time: null, endDate: null, endTime: null, status: 'Scheduled', priority: null,
    customerId: null, customerName: null, bookingId: null, bookingCode: null, groupType: null, groupId: null, groupName: null,
    location: null, destination: null, agentIds: [], details: [], links: [], cancelled: false,
    canReschedule: false, rescheduleTime: false, statuses: [], canDelete: false, canEdit: false, amount: null,
    note: null, extraSearch: '', ...o
  };
  e.search = norm([e.title, e.customerName, e.bookingCode, e.groupName, e.location, e.destination, e.extraSearch, e.note].filter(Boolean).join(' '));
  return e;
}
const bookingCancelled = (row) => row.booking_status === 'Cancelled';

// ---------------------------------------------------------------------------------------------------------------------
// builders: one per source table
// ---------------------------------------------------------------------------------------------------------------------
function flightEvents(db, r, today, only) {
  const w = where(r, only, 'f.departure_date', 'f.id');
  const rows = db.prepare(
    `SELECT f.*, ${BOOKING_COLS}, b.number_of_passengers,
        (SELECT COUNT(*) FROM flight_travellers x WHERE x.flight_id = f.id) AS trav_count,
        (SELECT COUNT(*) FROM flight_passengers p WHERE p.flight_id = f.id) AS legacy_count,
        EXISTS (SELECT 1 FROM flight_lead_passengers l WHERE l.flight_id = f.id AND l.on_flight = 0) AS lead_off
       FROM flights f LEFT JOIN bookings b ON b.id = f.booking_id LEFT JOIN customers c ON c.id = b.customer_id
      WHERE ${w.sql} AND f.departure_date IS NOT NULL AND f.departure_date != ''`
  ).all(w.params);
  const out = [];
  for (const f of rows) {
    const ctx = bookingCtx(f);
    let pax = f.booking_id ? f.trav_count + (f.lead_off ? 0 : 1) : 0;
    pax = Math.max(pax, f.legacy_count);
    if (!pax) pax = f.number_of_passengers || 0;
    const dep = flightTime.airportCode(f.departure_airport); const arr = flightTime.airportCode(f.arrival_airport);
    const depDate = day(f.departure_date); const arrDate = day(f.arrival_date);
    out.push(mk({
      key: `flight:${f.id}`, category: 'flight', date: depDate, time: hhmm(f.departure_time),
      title: `${f.airline || 'Flight'}${f.flight_number ? ` ${f.flight_number}` : ''} · ${dep || '?'} → ${arr || '?'}${f.leg_type === 'Return' ? ' (Return)' : ''}`,
      ...ctx, location: present(dep, arr) ? `${dep || '?'} → ${arr || '?'}` : null,
      status: f.status || 'Confirmed', cancelled: f.status === 'Cancelled' || bookingCancelled(f),
      priority: null, canReschedule: true, rescheduleTime: true, statuses: require('./flightService').STATUSES,
      extraSearch: `${f.flight_number || ''} ${f.airline || ''} ${f.pnr || ''}`,
      details: [
        ['Airline', f.airline || '—'], ['Flight Number', f.flight_number || '—'],
        ['Departure Airport', f.departure_airport || '—'], ['Arrival Airport', f.arrival_airport || '—'],
        ['Departure Date and Time (local)', flightStamp(depDate, f.departure_time, f.departure_airport)],
        ['Arrival Date and Time (local)', arrDate ? flightStamp(arrDate, f.arrival_time, f.arrival_airport) : 'Not set'],
        ['Passenger Count', pax || '—'], ['PNR', f.pnr || '—'], ['Flight Status', f.status || 'Confirmed']
      ],
      links: linksFor({ bookingId: ctx.bookingId, customerId: ctx.customerId, page: { label: 'Open Flights', path: '/flights' } })
    }));
  }
  return out;
}

function hotelEvents(db, r, today, only) {
  const w = only
    ? { sql: 'h.id = @only', params: { only: only.id } }
    : { sql: '((h.check_in >= @from AND h.check_in < @toX) OR (h.check_out >= @from AND h.check_out < @toX))', params: { from: r.from, toX: r.toX } };
  const rows = db.prepare(
    `SELECT h.*, ${BOOKING_COLS}, b.number_of_passengers,
        (SELECT COUNT(*) FROM hotel_guests g WHERE g.hotel_id = h.id) AS guest_rows
       FROM hotels h LEFT JOIN bookings b ON b.id = h.booking_id LEFT JOIN customers c ON c.id = b.customer_id
      WHERE ${w.sql}`
  ).all(w.params);
  const out = [];
  for (const h of rows) {
    const ctx = bookingCtx(h);
    const guests = h.guest_rows || h.number_of_guests || h.number_of_passengers || 0;
    const location = present(h.city, h.country);
    const cancelled = h.status === 'Cancelled' || bookingCancelled(h);
    const base = {
      ...ctx, location: location || null, status: h.status || 'Confirmed', cancelled, canReschedule: true,
      statuses: require('./hotelService').STATUSES, extraSearch: `${h.hotel_name || ''} ${h.confirmation_number || ''} ${h.booking_reference || ''}`,
      details: [
        ['Hotel Name', h.hotel_name || '—'], ['Location', present(h.city, h.country, h.address) || '—'],
        ['Check-in Date', fmtDate(day(h.check_in)) || 'Not set'], ['Check-out Date', fmtDate(day(h.check_out)) || 'Not set'],
        ['Nights', h.number_of_nights || '—'], ['Room Count', h.number_of_rooms || 1], ['Guest Count', guests || '—'],
        ['Booking Status', h.status || 'Confirmed'], ['Confirmation No.', h.confirmation_number || h.booking_reference || '—']
      ],
      links: linksFor({ bookingId: ctx.bookingId, customerId: ctx.customerId, page: { label: 'Open Hotels', path: '/hotels' } })
    };
    if (h.check_in) out.push(mk({ ...base, key: `hotel_in:${h.id}`, category: 'hotel_checkin', date: day(h.check_in), title: `Check-in · ${h.hotel_name || 'Hotel'}` }));
    if (h.check_out) out.push(mk({ ...base, key: `hotel_out:${h.id}`, category: 'hotel_checkout', date: day(h.check_out), title: `Check-out · ${h.hotel_name || 'Hotel'}` }));
  }
  return out;
}

function transportEvents(db, r, today, only) {
  const w = where(r, only, 'x.pickup_date', 'x.id');
  const rows = db.prepare(
    `SELECT x.*, ${BOOKING_COLS}, b.number_of_passengers,
        (SELECT COUNT(*) FROM transportation_travellers t WHERE t.transportation_id = x.id) AS member_count
       FROM transportation x LEFT JOIN bookings b ON b.id = x.booking_id LEFT JOIN customers c ON c.id = b.customer_id
      WHERE ${w.sql} AND x.pickup_date IS NOT NULL AND x.pickup_date != ''`
  ).all(w.params);
  return rows.map((x) => {
    const ctx = bookingCtx(x);
    const pax = x.member_count || x.number_of_passengers || 0;
    return mk({
      key: `transport:${x.id}`, category: 'transport', date: day(x.pickup_date), time: hhmm(x.pickup_time),
      title: `Transport · ${x.pickup_location || 'Pickup'}${x.drop_location ? ` → ${x.drop_location}` : ''}`,
      ...ctx, location: x.pickup_location || null, status: x.status || 'Scheduled',
      cancelled: x.status === 'Cancelled' || bookingCancelled(x), canReschedule: true, rescheduleTime: true,
      statuses: require('./transportationService').STATUSES, extraSearch: `${x.driver || ''} ${x.vehicle || ''} ${x.vehicle_number || ''}`,
      details: [
        ['Vehicle', present(x.vehicle, x.vehicle_number) || x.transport_type || '—'], ['Driver', present(x.driver, x.driver_phone) || '—'],
        ['Pickup Location', x.pickup_location || '—'], ['Drop-off Location', x.drop_location || '—'],
        ['Pickup Date and Time', `${fmtDate(day(x.pickup_date))}${x.pickup_time ? `, ${hhmm(x.pickup_time)}` : ''}`],
        ['Passenger Count', pax || '—'], ['Transport Status', x.status || 'Scheduled']
      ],
      links: linksFor({ bookingId: ctx.bookingId, customerId: ctx.customerId, page: { label: 'Open Transportation', path: '/transportation' } })
    });
  });
}

/** Where a group is right now. Cancelled = it had bookings and every one is cancelled. */
function groupStatus(g, today) {
  if (g.bk_all > 0 && g.bk_active === 0) return 'Cancelled';
  const dep = day(g.departure_date); const ret = day(g.return_date);
  if (!dep) return 'Upcoming';
  if (today < dep) return 'Upcoming';
  if (ret && today > ret) return 'Returned';
  return 'Currently Abroad';
}
const GROUP_TABLES = {
  Umrah: { table: 'umrah_groups', pax: 'umrah_group_passengers', fk: 'group_id', total: 'total_passengers', page: '/umrah' },
  Hajj: { table: 'hajj_groups', pax: 'hajj_group_pilgrims', fk: 'group_id', total: 'total_pilgrims', page: '/hajj' }
};
function groupRows(db, type, extraWhere = '', params = {}) {
  const t = GROUP_TABLES[type];
  return db.prepare(
    `SELECT g.id, g.group_name, g.departure_date, g.return_date, g.visa_status, g.${t.total} AS total_count, g.leader_name,
        (SELECT COALESCE(SUM(p.seats), 0) FROM ${t.pax} p WHERE p.${t.fk} = g.id) AS seat_count,
        (SELECT COUNT(*) FROM bookings b WHERE b.group_type = @type AND b.group_id = g.id) AS bk_all,
        (SELECT COUNT(*) FROM bookings b WHERE b.group_type = @type AND b.group_id = g.id AND b.status != 'Cancelled') AS bk_active,
        (SELECT b.destination FROM bookings b WHERE b.group_type = @type AND b.group_id = g.id AND b.destination IS NOT NULL AND b.destination != '' LIMIT 1) AS destination
       FROM ${t.table} g ${extraWhere}`
  ).all({ type, ...params });
}

function groupEvents(db, r, today, only) {
  const out = [];
  for (const type of ['Umrah', 'Hajj']) {
    if (only && only.a && only.a.toLowerCase() !== type.toLowerCase()) continue;
    const w = only
      ? { sql: 'WHERE g.id = @only', params: { only: only.id } }
      : { sql: 'WHERE ((g.departure_date >= @from AND g.departure_date < @toX) OR (g.return_date >= @from AND g.return_date < @toX))', params: { from: r.from, toX: r.toX } };
    const t = GROUP_TABLES[type]; const lc = type.toLowerCase();
    for (const g of groupRows(db, type, w.sql, w.params)) {
      const status = groupStatus(g, today);
      const count = g.seat_count > 0 ? g.seat_count : g.total_count || 0;
      const base = {
        groupType: type, groupId: g.id, groupName: g.group_name, destination: g.destination || null, status,
        cancelled: status === 'Cancelled', canReschedule: true, extraSearch: `${type} ${g.leader_name || ''}`,
        details: [
          ['Group Name', g.group_name], ['Group Type', type], ['Departure Date', fmtDate(day(g.departure_date)) || 'Not set'],
          ['Return Date', fmtDate(day(g.return_date)) || 'Not set'], ['Traveller Count', count],
          ['Current Group Status', status], ['Visa Status', g.visa_status || '—'], ['Group Leader', g.leader_name || '—']
        ],
        links: [{ label: `Open ${type} Group`, path: t.page }]
      };
      if (g.departure_date) out.push(mk({ ...base, key: `group_dep:${lc}:${g.id}`, category: `${lc}_departure`, date: day(g.departure_date), title: `${g.group_name} · departs` }));
      if (g.return_date) out.push(mk({ ...base, key: `group_ret:${lc}:${g.id}`, category: `${lc}_return`, date: day(g.return_date), title: `${g.group_name} · returns` }));
    }
  }
  return out;
}

/** An Umrah/Hajj booking that is NOT in a group still has its own departure and return (grouped ones are shown through the group, so nothing is doubled). */
function bookingTravelEvents(db, r, today, only) {
  const w = only
    ? { sql: 'b.id = @only', params: { only: only.id } }
    : { sql: '((b.departure_date >= @from AND b.departure_date < @toX) OR (b.return_date >= @from AND b.return_date < @toX))', params: { from: r.from, toX: r.toX } };
  const rows = db.prepare(
    `SELECT b.id AS booking_id, b.booking_type, b.departure_date, b.return_date, b.number_of_passengers, ${BOOKING_COLS}
       FROM bookings b LEFT JOIN customers c ON c.id = b.customer_id
      WHERE ${w.sql} AND b.booking_type IN ('Umrah', 'Hajj') AND (b.group_id IS NULL OR b.group_id = 0)`
  ).all(w.params);
  const out = [];
  for (const b of rows) {
    const ctx = bookingCtx(b); const lc = b.booking_type.toLowerCase();
    const cancelled = b.booking_status === 'Cancelled';
    const status = cancelled ? 'Cancelled' : groupStatus({ bk_all: 0, bk_active: 0, departure_date: b.departure_date, return_date: b.return_date }, today);
    const base = {
      ...ctx, groupType: b.booking_type, groupName: b.booking_code, status, cancelled,
      details: [
        ['Group Name', `${b.booking_code} (individual booking)`], ['Group Type', b.booking_type],
        ['Departure Date', fmtDate(day(b.departure_date)) || 'Not set'], ['Return Date', fmtDate(day(b.return_date)) || 'Not set'],
        ['Traveller Count', b.number_of_passengers || 1], ['Current Group Status', status]
      ],
      links: linksFor({ bookingId: ctx.bookingId, customerId: ctx.customerId })
    };
    if (b.departure_date) out.push(mk({ ...base, key: `bkdep:${b.booking_id}`, category: `${lc}_departure`, date: day(b.departure_date), title: `${b.customer_name || b.booking_code} · departs` }));
    if (b.return_date) out.push(mk({ ...base, key: `bkret:${b.booking_id}`, category: `${lc}_return`, date: day(b.return_date), title: `${b.customer_name || b.booking_code} · returns` }));
  }
  return out;
}

function deadlineDetail(type, customerName, date, today, status, extra = []) {
  return [['Deadline Type', type], ['Customer Name', customerName || '—'], ...extra, ['Due Date', fmtDate(date)], ['Remaining Days', remainingText(date, today)], ['Status', status]];
}
function remainingText(date, today) {
  const n = daysBetween(today, date);
  if (n === 0) return 'Due today';
  return n > 0 ? `${n} day${n === 1 ? '' : 's'} left` : `${-n} day${n === -1 ? '' : 's'} overdue`;
}

function deadlineEvents(db, r, today, only) {
  const w = where(r, only, 'd.due_date', 'd.id');
  const rows = db.prepare(
    `SELECT d.id, d.deadline_type, d.title, d.due_date, d.status, d.notes, d.auto_key, d.supplier_id, d.booking_id, d.customer_id AS d_customer_id,
        ${BOOKING_COLS.replace('b.customer_id,', 'b.customer_id AS b_customer_id,')}, s.name AS supplier_name, dc.full_name AS d_customer_name
       FROM deadlines d LEFT JOIN bookings b ON b.id = d.booking_id LEFT JOIN customers c ON c.id = b.customer_id
       LEFT JOIN customers dc ON dc.id = d.customer_id LEFT JOIN suppliers s ON s.id = d.supplier_id
      WHERE ${w.sql}`
  ).all(w.params);
  return rows.map((d) => {
    const customerId = d.d_customer_id || d.b_customer_id || null;
    const customerName = d.d_customer_name || d.customer_name || null;
    const ctx = bookingCtx({ ...d, customer_id: customerId, customer_name: customerName });
    const supplierSide = d.deadline_type === 'Payment' && d.supplier_id;
    const category = d.deadline_type === 'Visa' ? 'visa_deadline' : d.deadline_type === 'Payment' ? (supplierSide ? 'supplier_payment' : 'customer_payment') : 'general';
    const label = d.title || `${d.deadline_type} deadline`;
    const date = day(d.due_date);
    return mk({
      key: `deadline:${d.id}`, category, date, title: label, ...ctx, status: d.status || 'Pending',
      cancelled: d.status === 'Cancelled' || bookingCancelled(d), canReschedule: true, statuses: require('./deadlineService').STATUSES,
      canDelete: !d.auto_key, extraSearch: `${d.deadline_type} ${d.supplier_name || ''}`,
      details: deadlineDetail(`${d.deadline_type}${d.deadline_type === 'Visa' ? '' : ' deadline'}`, supplierSide ? d.supplier_name : customerName, date, today, d.status || 'Pending',
        [...(supplierSide && customerName ? [['Customer Name (booking)', customerName]] : []), ['Details', d.notes || label]]),
      links: [...linksFor({ bookingId: ctx.bookingId, customerId }), { label: 'Open Deadlines', path: '/deadlines' }]
    });
  });
}

/** Visa expiry from the visa application, and from Visa documents kept on a person (the same person+date is never listed twice). */
function visaExpiryEvents(db, r, today, only) {
  const out = []; const seen = new Set();
  if (!only || only.src === 'visa_exp') {
    const w = where(r, only, 'v.expiry_date', 'v.id');
    const rows = db.prepare(
      `SELECT v.id, v.expiry_date, v.country, v.visa_type, v.visa_number, v.status, v.traveller_id, v.booking_id, v.customer_id AS v_customer_id,
          ${BOOKING_COLS.replace('b.customer_id,', 'b.customer_id AS b_customer_id,')}, vc.full_name AS v_customer_name, t.full_name AS traveller_name
         FROM visa_applications v LEFT JOIN bookings b ON b.id = v.booking_id LEFT JOIN customers c ON c.id = b.customer_id
         LEFT JOIN customers vc ON vc.id = v.customer_id LEFT JOIN travellers t ON t.id = v.traveller_id
        WHERE ${w.sql} AND v.expiry_date IS NOT NULL AND v.expiry_date != '' AND COALESCE(v.status, '') != 'Rejected'`
    ).all(w.params);
    for (const v of rows) {
      const customerId = v.v_customer_id || v.b_customer_id; const customerName = v.v_customer_name || v.customer_name;
      const who = v.traveller_name || customerName; const date = day(v.expiry_date);
      seen.add(`${customerId}|${v.traveller_id || ''}|${date}`);
      const ctx = bookingCtx({ ...v, customer_id: customerId, customer_name: customerName });
      out.push(mk({
        key: `visa_exp:${v.id}`, category: 'visa_deadline', date, title: `Visa expires · ${who || 'Traveller'}${v.country ? ` (${v.country})` : ''}`, ...ctx,
        status: v.status || 'Pending', cancelled: bookingCancelled(v),
        details: deadlineDetail('Visa Expiry', customerName, date, today, v.status || 'Pending', [['Traveller', who || '—'], ['Country / Visa Type', present(v.country, v.visa_type) || '—'], ['Visa No.', v.visa_number || '—']]),
        links: [...linksFor({ bookingId: ctx.bookingId, customerId }), { label: 'Open Visa', path: '/visa' }]
      }));
    }
  }
  return { events: out, seen };
}

function documentEvents(db, r, today, only, seenVisa) {
  const w = where(r, only, 'd.expiry_date', 'd.id');
  const rows = db.prepare(
    `SELECT d.id, d.doc_type, d.doc_number, d.expiry_date, d.status, d.customer_id, d.traveller_id, c.full_name AS customer_name, t.full_name AS traveller_name
       FROM person_documents d JOIN customers c ON c.id = d.customer_id LEFT JOIN travellers t ON t.id = d.traveller_id
      WHERE ${w.sql} AND d.doc_type IN ('Visa', 'Passport') AND d.expiry_date IS NOT NULL AND d.expiry_date != '' AND d.status != 'Rejected'`
  ).all(w.params);
  const out = [];
  for (const d of rows) {
    const date = day(d.expiry_date); const who = d.traveller_name || d.customer_name;
    const isVisa = d.doc_type === 'Visa';
    if (isVisa && seenVisa && seenVisa.has(`${d.customer_id}|${d.traveller_id || ''}|${date}`)) continue;
    if (!isVisa && !only && !relevantPerson(db, d.customer_id, d.traveller_id)) continue;
    out.push(mk({
      key: `doc:${d.id}`, category: isVisa ? 'visa_deadline' : 'passport_expiry', date,
      title: `${isVisa ? 'Visa' : 'Passport'} expires · ${who}`, customerId: d.customer_id, customerName: d.customer_name, status: d.status,
      details: deadlineDetail(isVisa ? 'Visa Expiry' : 'Passport Expiry', d.customer_name, date, today, passportState(date, today), [['Traveller', who], ['Document No.', d.doc_number || '—']]),
      links: [{ label: 'Open Customer', path: `/customers/${d.customer_id}/360` }, { label: 'Open Documents', path: '/documents' }]
    }));
  }
  return out;
}

function passportState(date, today) {
  const n = daysBetween(today, date);
  return n < 0 ? 'Expired' : n <= 180 ? 'Expiring Soon' : 'Valid';
}
/** Passport expiry only matters for people who are on a live booking (not cancelled / completed). */
function relevantPerson(db, customerId, travellerId) {
  if (customerId && db.prepare(`SELECT 1 FROM bookings WHERE customer_id = ? AND status ${OPEN_BOOKING} LIMIT 1`).get(customerId)) return true;
  if (travellerId && db.prepare(`SELECT 1 FROM booking_travellers bt JOIN bookings b ON b.id = bt.booking_id WHERE bt.traveller_id = ? AND b.status ${OPEN_BOOKING} LIMIT 1`).get(travellerId)) return true;
  return false;
}

function passportEvents(db, r, today, only) {
  const out = []; const seen = new Set();
  const push = (key, name, ownerId, ownerName, travellerLabel, number, date, booking) => {
    const dedupe = `${norm(name)}|${number || ''}|${date}`;
    if (seen.has(dedupe)) return; seen.add(dedupe);
    const ctx = booking ? bookingCtx(booking) : { bookingId: null, bookingCode: null, customerId: ownerId, customerName: ownerName, destination: null, agentIds: [] };
    const state = passportState(date, today);
    out.push(mk({
      key, category: 'passport_expiry', date, title: `Passport expires · ${name}`, ...ctx, customerId: ownerId, customerName: ownerName,
      status: state, details: deadlineDetail('Passport Expiry', ownerName, date, today, state, [['Passport Holder', name], ['Passport No.', number || '—']]),
      links: [...linksFor({ bookingId: ctx.bookingId, customerId: ownerId }), { label: 'Open Documents', path: '/documents' }]
    }));
  };
  const nextBooking = (sql, id) => db.prepare(sql).get(id);
  if (!only || only.src === 'pc') {
    const w = where(r, only, 'c.passport_expiry_date', 'c.id');
    for (const c of db.prepare(`SELECT c.id, c.full_name, c.passport_number, c.passport_expiry_date FROM customers c WHERE ${w.sql} AND c.passport_expiry_date IS NOT NULL AND c.passport_expiry_date != '' AND COALESCE(c.status, 'Active') = 'Active'`).all(w.params)) {
      if (!only && !relevantPerson(db, c.id, null)) continue;
      const bk = nextBooking(`SELECT b.id AS booking_id, ${BOOKING_COLS} FROM bookings b JOIN customers c ON c.id = b.customer_id WHERE b.customer_id = ? AND b.status ${OPEN_BOOKING} ORDER BY COALESCE(b.departure_date, '9999') LIMIT 1`, c.id);
      push(`pc:${c.id}`, c.full_name, c.id, c.full_name, null, c.passport_number, day(c.passport_expiry_date), bk);
    }
  }
  if (!only || only.src === 'pt') {
    const w = where(r, only, 't.passport_expiry_date', 't.id');
    for (const t of db.prepare(`SELECT t.id, t.full_name, t.passport_number, t.passport_expiry_date, t.customer_id, c.full_name AS owner_name FROM travellers t LEFT JOIN customers c ON c.id = t.customer_id WHERE ${w.sql} AND t.passport_expiry_date IS NOT NULL AND t.passport_expiry_date != ''`).all(w.params)) {
      if (!only && !relevantPerson(db, null, t.id)) continue;
      const bk = nextBooking(`SELECT b.id AS booking_id, ${BOOKING_COLS} FROM booking_travellers bt JOIN bookings b ON b.id = bt.booking_id JOIN customers c ON c.id = b.customer_id WHERE bt.traveller_id = ? AND b.status ${OPEN_BOOKING} ORDER BY COALESCE(b.departure_date, '9999') LIMIT 1`, t.id);
      push(`pt:${t.id}`, t.full_name, t.customer_id || (bk && bk.customer_id) || null, t.owner_name || (bk && bk.customer_name) || null, null, t.passport_number, day(t.passport_expiry_date), bk);
    }
  }
  return { events: out, seen };
}

function invoiceDueEvents(db, r, today, only) {
  const w = where(r, only, 'i.due_date', 'i.id');
  const rows = db.prepare(
    `SELECT i.id, i.invoice_number, i.due_date, i.remaining_amount, i.total, i.status AS invoice_status, i.currency, i.booking_id, i.customer_id,
        c.full_name AS customer_name, b.booking_code, b.status AS booking_status, b.destination, b.sales_agent_id, b.operations_agent_id
       FROM invoices i LEFT JOIN customers c ON c.id = i.customer_id LEFT JOIN bookings b ON b.id = i.booking_id
      WHERE ${w.sql} AND i.due_date IS NOT NULL AND i.due_date != '' AND ${only ? '1=1' : "i.remaining_amount > 0.005 AND i.status NOT IN ('Cancelled', 'Paid')"}`
  ).all(w.params);
  return rows.map((i) => {
    const ctx = bookingCtx(i); const date = day(i.due_date);
    const paid = Number(i.remaining_amount) <= 0.005 || i.invoice_status === 'Paid';
    return mk({
      key: `inv_due:${i.id}`, category: 'customer_payment', date, title: `Payment due · ${i.invoice_number}`, ...ctx,
      status: paid ? 'Paid' : i.invoice_status, cancelled: i.invoice_status === 'Cancelled' || bookingCancelled(i), canReschedule: true,
      amount: i.remaining_amount, extraSearch: i.invoice_number,
      details: deadlineDetail('Customer Payment', i.customer_name, date, today, paid ? 'Paid' : i.invoice_status, [['Invoice No.', i.invoice_number], ['Amount Due', money(i.remaining_amount, i.currency)], ['Invoice Total', money(i.total, i.currency)]]),
      links: [...linksFor({ bookingId: ctx.bookingId, customerId: ctx.customerId }), { label: 'Open Invoices', path: '/invoices' }]
    });
  });
}

function supplierDueEvents(db, r, today, only) {
  const w = where(r, only, 'si.due_date', 'si.id');
  const rows = db.prepare(
    `SELECT si.id, si.invoice_number, si.due_date, si.remaining_amount, si.total, si.status AS invoice_status, si.currency, si.booking_id, s.name AS supplier_name,
        c.full_name AS customer_name, b.customer_id, b.booking_code, b.status AS booking_status, b.destination, b.sales_agent_id, b.operations_agent_id
       FROM supplier_invoices si LEFT JOIN suppliers s ON s.id = si.supplier_id LEFT JOIN bookings b ON b.id = si.booking_id LEFT JOIN customers c ON c.id = b.customer_id
      WHERE ${w.sql} AND si.due_date IS NOT NULL AND si.due_date != '' AND ${only ? '1=1' : "si.remaining_amount > 0.005 AND si.status != 'Paid'"}`
  ).all(w.params);
  return rows.map((i) => {
    const ctx = bookingCtx({ ...i, booking_id: i.booking_id }); const date = day(i.due_date);
    const paid = Number(i.remaining_amount) <= 0.005 || i.invoice_status === 'Paid';
    return mk({
      key: `sinv_due:${i.id}`, category: 'supplier_payment', date, title: `Supplier payment due · ${i.supplier_name || 'Supplier'}`, ...ctx,
      status: paid ? 'Paid' : i.invoice_status, cancelled: bookingCancelled(i), canReschedule: true, amount: i.remaining_amount, extraSearch: `${i.invoice_number} ${i.supplier_name || ''}`,
      details: deadlineDetail('Supplier Payment', i.supplier_name, date, today, paid ? 'Paid' : i.invoice_status, [['Supplier Invoice No.', i.invoice_number], ['Amount Due', money(i.remaining_amount, i.currency)], ['Booking', i.booking_code || '—']]),
      links: [...linksFor({ bookingId: ctx.bookingId, customerId: ctx.customerId }), { label: 'Open Supplier Invoices', path: '/supplier-invoices' }]
    });
  });
}

function followUpEvents(db, r, today, only) {
  const w = where(r, only, 'f.follow_up_date', 'f.id');
  const rows = db.prepare(
    `SELECT f.id, f.follow_up_date, f.reminder_time, f.status, f.priority, f.purpose, f.notes, f.contact_name, f.contact_phone, f.auto_key, f.assigned_user_id,
        f.customer_id, f.booking_id, c.full_name AS customer_name, l.full_name AS lead_name, b.booking_code, b.status AS booking_status, b.destination
       FROM follow_ups f LEFT JOIN customers c ON c.id = f.customer_id LEFT JOIN leads l ON l.id = f.lead_id LEFT JOIN bookings b ON b.id = f.booking_id
      WHERE ${w.sql}`
  ).all(w.params);
  return rows.map((f) => {
    const who = f.customer_name || f.lead_name || f.contact_name || 'Customer'; const date = day(f.follow_up_date);
    const closed = f.status === 'Completed' || f.status === 'Cancelled';
    const bookingGone = f.booking_status === 'Cancelled';
    const status = closed ? f.status : date < today ? 'Overdue' : 'Pending';
    return mk({
      key: `followup:${f.id}`, category: 'follow_up', date, time: hhmm(f.reminder_time), title: `Follow-up · ${who}${f.purpose ? ` — ${f.purpose}` : ''}`,
      customerId: f.customer_id, customerName: who, bookingId: f.booking_id, bookingCode: f.booking_code, destination: f.destination,
      agentIds: [f.assigned_user_id].filter(Boolean), priority: f.priority, status, cancelled: f.status === 'Cancelled' || (bookingGone && !closed),
      canReschedule: true, rescheduleTime: true, statuses: ['Pending', 'Completed', 'Cancelled'], canDelete: !f.auto_key, extraSearch: `${f.contact_phone || ''}`,
      details: [['Follow-up With', who], ['Purpose', f.purpose || '—'], ['Due Date', fmtDate(date)], ['Time', hhmm(f.reminder_time) || 'Any time'], ['Remaining Days', remainingText(date, today)], ['Priority', f.priority || 'Medium'], ['Status', status], ['Notes', f.notes || '—']],
      links: [...linksFor({ bookingId: f.booking_id, customerId: f.customer_id }), { label: 'Open Follow-ups', path: '/followups' }]
    });
  });
}

function taskEvents(db, r, today, only) {
  const w = where(r, only, 't.due_date', 't.id');
  const rows = db.prepare(
    `SELECT t.id, t.title, t.description, t.due_date, t.status, t.priority, t.auto_key, t.assigned_user_id, t.booking_id, t.customer_id,
        c.full_name AS customer_name, b.booking_code, b.status AS booking_status, b.destination, u.full_name AS assignee
       FROM tasks t LEFT JOIN customers c ON c.id = t.customer_id LEFT JOIN bookings b ON b.id = t.booking_id LEFT JOIN users u ON u.id = t.assigned_user_id
      WHERE ${w.sql} AND t.due_date IS NOT NULL AND t.due_date != ''`
  ).all(w.params);
  return rows.map((t) => {
    const date = day(t.due_date); const closed = t.status === 'Completed' || t.status === 'Cancelled';
    return mk({
      key: `task:${t.id}`, category: 'general', date, title: `Task · ${t.title}`, customerId: t.customer_id, customerName: t.customer_name, bookingId: t.booking_id, bookingCode: t.booking_code,
      destination: t.destination, agentIds: [t.assigned_user_id].filter(Boolean), priority: t.priority, status: closed ? t.status : date < today ? 'Overdue' : t.status,
      cancelled: t.status === 'Cancelled' || (t.booking_status === 'Cancelled' && !closed), canReschedule: true, statuses: require('./taskService').STATUSES.filter((s) => s !== 'Overdue'), canDelete: !t.auto_key,
      details: [['Task', t.title], ['Assigned To', t.assignee || '—'], ['Due Date', fmtDate(date)], ['Remaining Days', remainingText(date, today)], ['Priority', t.priority || 'Medium'], ['Status', t.status], ['Description', t.description || '—']],
      links: [...linksFor({ bookingId: t.booking_id, customerId: t.customer_id }), { label: 'Open Tasks', path: '/tasks' }]
    });
  });
}

function manualEvents(db, r, today, only) {
  const w = where(r, only, 'e.event_date', 'e.id');
  const rows = db.prepare(
    `SELECT e.*, c.full_name AS customer_name, b.booking_code, b.status AS booking_status, b.destination, u.full_name AS assignee
       FROM calendar_events e LEFT JOIN customers c ON c.id = e.customer_id LEFT JOIN bookings b ON b.id = e.booking_id LEFT JOIN users u ON u.id = e.assigned_user_id
      WHERE ${w.sql}`
  ).all(w.params);
  return rows.map((e) => {
    const cancelled = e.status === 'Cancelled' || (e.booking_status === 'Cancelled' && e.status !== 'Completed');
    const date = e.event_date;
    return mk({
      key: `manual:${e.id}`, manual: true, category: CATEGORY_KEYS.includes(e.category) ? e.category : 'general', date, time: hhmm(e.start_time), endDate: e.end_date || null, endTime: hhmm(e.end_time),
      title: e.title, customerId: e.customer_id, customerName: e.customer_name, bookingId: e.booking_id, bookingCode: e.booking_code, destination: e.destination, location: e.location,
      groupType: e.group_type, groupId: e.group_id, agentIds: [e.assigned_user_id].filter(Boolean), priority: e.priority, status: e.status, cancelled,
      canReschedule: true, rescheduleTime: true, statuses: MANUAL_STATUSES, canDelete: true, canEdit: true, note: e.description,
      remindDaysBefore: e.remind_days_before, description: e.description, assignedUserId: e.assigned_user_id,
      details: [['Event', e.title], ['Date', fmtDate(date) + (e.start_time ? `, ${hhmm(e.start_time)}${e.end_time ? ` – ${hhmm(e.end_time)}` : ''}` : '')], ...(e.end_date ? [['Until', fmtDate(e.end_date)]] : []), ['Location', e.location || '—'], ['Customer', e.customer_name || '—'], ['Priority', e.priority || 'Medium'], ['Assigned To', e.assignee || '—'], ['Reminder', e.remind_days_before === null || e.remind_days_before === undefined ? 'None' : `${e.remind_days_before} day(s) before`], ['Status', e.status], ['Notes', e.description || '—']],
      links: linksFor({ bookingId: e.booking_id, customerId: e.customer_id })
    });
  });
}

// ---------------------------------------------------------------------------------------------------------------------
// putting it together
// ---------------------------------------------------------------------------------------------------------------------
function statusGroup(e, today) {
  if (e.cancelled || e.status === 'Cancelled') return 'Cancelled';
  if (['Completed', 'Returned', 'Paid', 'Done'].includes(e.status)) return 'Completed';
  if (DEADLINE_LIKE.has(e.category)) return e.date < today ? 'Overdue' : 'Scheduled';
  return e.date < today ? 'Completed' : 'Scheduled';
}

function buildAll(db, r, today, only = null) {
  const out = [];
  const src = only ? only.src : null;
  const want = (...names) => !src || names.includes(src);
  if (want('flight')) out.push(...flightEvents(db, r, today, only));
  if (want('hotel_in', 'hotel_out')) out.push(...hotelEvents(db, r, today, only));
  if (want('transport')) out.push(...transportEvents(db, r, today, only));
  if (want('group_dep', 'group_ret')) out.push(...groupEvents(db, r, today, only));
  if (want('bkdep', 'bkret')) out.push(...bookingTravelEvents(db, r, today, only));
  if (want('deadline')) out.push(...deadlineEvents(db, r, today, only));
  const visa = want('visa_exp') ? visaExpiryEvents(db, r, today, only) : { events: [], seen: new Set() };
  out.push(...visa.events);
  if (want('doc')) out.push(...documentEvents(db, r, today, only, visa.seen));
  if (want('pc', 'pt')) {
    const p = passportEvents(db, r, today, only);
    // a passport kept as a document AND on the customer/traveller card is one event, not two
    const docKeys = new Set(out.filter((e) => e.key.startsWith('doc:') && e.category === 'passport_expiry').map((e) => `${norm(e.title.replace(/^Passport expires · /, ''))}|${e.date}`));
    out.push(...p.events.filter((e) => only || !docKeys.has(`${norm(e.title.replace(/^Passport expires · /, ''))}|${e.date}`)));
  }
  if (want('inv_due')) out.push(...invoiceDueEvents(db, r, today, only));
  if (want('sinv_due')) out.push(...supplierDueEvents(db, r, today, only));
  if (want('followup')) out.push(...followUpEvents(db, r, today, only));
  if (want('task')) out.push(...taskEvents(db, r, today, only));
  if (want('manual')) out.push(...manualEvents(db, r, today, only));
  const inRange = only ? out : out.filter((e) => e.date >= r.from && e.date < r.toX);
  for (const e of inRange) {
    e.remainingDays = daysBetween(today, e.date);
    e.statusGroup = statusGroup(e, today);
  }
  return inRange;
}

function applyFilters(events, f = {}) {
  let out = events;
  if (Array.isArray(f.categories) && f.categories.length) { const set = new Set(f.categories); out = out.filter((e) => set.has(e.category)); }
  if (f.customerId) out = out.filter((e) => Number(e.customerId) === Number(f.customerId));
  if (f.bookingId) out = out.filter((e) => Number(e.bookingId) === Number(f.bookingId));
  if (f.group) { const [t, id] = String(f.group).split(':'); out = out.filter((e) => e.groupType === t && Number(e.groupId) === Number(id)); }
  if (f.destination && String(f.destination).trim()) { const q = norm(f.destination); out = out.filter((e) => norm(`${e.destination || ''} ${e.location || ''}`).includes(q)); }
  if (f.agentId) out = out.filter((e) => e.agentIds.map(Number).includes(Number(f.agentId)));
  if (f.status && STATUS_FILTERS.includes(f.status)) out = out.filter((e) => e.statusGroup === f.status);
  else out = out.filter((e) => e.statusGroup !== 'Cancelled'); // cancelled work is not an active event unless asked for
  if (f.search && String(f.search).trim()) {
    const tokens = norm(f.search).split(' ');
    out = out.filter((e) => tokens.every((t) => e.search.includes(t)));
  }
  return out;
}

function sortEvents(events) {
  return events.sort((a, b) => (a.date !== b.date ? (a.date < b.date ? -1 : 1) : (a.time || '99:99') < (b.time || '99:99') ? -1 : (a.time || '99:99') > (b.time || '99:99') ? 1 : a.title.localeCompare(b.title)));
}
function cleanEvents(events) { return events.map(({ search, ...rest }) => rest); }

/** Events for a date range, with every filter applied. Search with no range looks a year back and two years ahead. */
function events(params = {}) {
  const db = getDb(); const today = localToday();
  let from = params.from; let to = params.to;
  if ((!from || !to) && params.search && String(params.search).trim()) { from = from || addDays(today, -365); to = to || addDays(today, 730); }
  if (!isDate(from) || !isDate(to)) throw new Error('A valid date range is required.');
  if (from > to) throw new Error('The start date cannot be after the end date.');
  if (daysBetween(from, to) > 1100) throw new Error('Please choose a date range of three years or less.');
  const r = { from, to, toX: addDays(to, 1) };
  return { today, from, to, events: cleanEvents(sortEvents(applyFilters(buildAll(db, r, today), params))) };
}

// ---------------------------------------------------------------------------------------------------------------------
// statistics (the five top cards) - live counts from "today" forward, cancelled work excluded
// ---------------------------------------------------------------------------------------------------------------------
function stats() {
  const db = getDb(); const today = localToday(); const week = addDays(today, 7);
  const one = (sql, params = {}) => db.prepare(sql).get({ today, week, ...params });
  const flights = one(
    `SELECT COUNT(*) AS total, COALESCE(SUM(f.departure_date < @week), 0) AS next7, COALESCE(SUM(f.departure_date = @today), 0) AS today
       FROM flights f LEFT JOIN bookings b ON b.id = f.booking_id
      WHERE f.departure_date >= @today AND COALESCE(f.status, '') NOT IN ('Cancelled', 'Completed') AND COALESCE(b.status, '') != 'Cancelled'`);
  const nextFlight = one(
    `SELECT f.departure_date AS date, f.airline, f.flight_number, f.departure_airport, f.arrival_airport FROM flights f LEFT JOIN bookings b ON b.id = f.booking_id
      WHERE f.departure_date >= @today AND COALESCE(f.status, '') NOT IN ('Cancelled', 'Completed') AND COALESCE(b.status, '') != 'Cancelled' ORDER BY f.departure_date, f.departure_time LIMIT 1`);
  const hotels = one(
    `SELECT COUNT(*) AS total, COALESCE(SUM(h.check_in < @week), 0) AS next7, COALESCE(SUM(h.check_in = @today), 0) AS today
       FROM hotels h LEFT JOIN bookings b ON b.id = h.booking_id
      WHERE h.check_in >= @today AND COALESCE(h.status, '') NOT IN ('Cancelled', 'Completed') AND COALESCE(b.status, '') != 'Cancelled'`);
  const nextHotel = one(
    `SELECT h.check_in AS date, h.hotel_name, h.city FROM hotels h LEFT JOIN bookings b ON b.id = h.booking_id
      WHERE h.check_in >= @today AND COALESCE(h.status, '') NOT IN ('Cancelled', 'Completed') AND COALESCE(b.status, '') != 'Cancelled' ORDER BY h.check_in LIMIT 1`);
  const transport = one(
    `SELECT COUNT(*) AS total, COALESCE(SUM(x.pickup_date < @week), 0) AS next7, COALESCE(SUM(x.pickup_date = @today), 0) AS today
       FROM transportation x LEFT JOIN bookings b ON b.id = x.booking_id
      WHERE x.pickup_date >= @today AND COALESCE(x.status, '') NOT IN ('Cancelled', 'Completed') AND COALESCE(b.status, '') != 'Cancelled'`);
  const nextTransport = one(
    `SELECT x.pickup_date AS date, x.pickup_location, x.drop_location FROM transportation x LEFT JOIN bookings b ON b.id = x.booking_id
      WHERE x.pickup_date >= @today AND COALESCE(x.status, '') NOT IN ('Cancelled', 'Completed') AND COALESCE(b.status, '') != 'Cancelled' ORDER BY x.pickup_date, x.pickup_time LIMIT 1`);
  const groupStats = (type) => {
    const rows = groupRows(db, type).map((g) => ({ ...g, state: groupStatus(g, today) }));
    const active = rows.filter((g) => g.state === 'Upcoming' || g.state === 'Currently Abroad');
    const next = active.filter((g) => g.state === 'Upcoming' && g.departure_date).sort((a, b) => (a.departure_date < b.departure_date ? -1 : 1))[0];
    return {
      total: active.length, abroad: active.filter((g) => g.state === 'Currently Abroad').length, upcoming: active.filter((g) => g.state === 'Upcoming').length,
      next: next ? { date: day(next.departure_date), label: next.group_name } : null
    };
  };
  const label = (parts) => parts.filter(Boolean).join(' ');
  return {
    today,
    flights: { ...flights, next: nextFlight ? { date: day(nextFlight.date), label: label([nextFlight.airline, nextFlight.flight_number]) || `${flightTime.airportCode(nextFlight.departure_airport)} → ${flightTime.airportCode(nextFlight.arrival_airport)}` } : null },
    hotels: { ...hotels, next: nextHotel ? { date: day(nextHotel.date), label: nextHotel.hotel_name || nextHotel.city || 'Hotel' } : null },
    transport: { ...transport, next: nextTransport ? { date: day(nextTransport.date), label: `${nextTransport.pickup_location || 'Pickup'}${nextTransport.drop_location ? ` → ${nextTransport.drop_location}` : ''}` } : null },
    umrah: groupStats('Umrah'),
    hajj: groupStats('Hajj')
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// reminders panel
// ---------------------------------------------------------------------------------------------------------------------
const REMINDER_WINDOW = { visa_deadline: 60, passport_expiry: 90, customer_payment: 30, supplier_payment: 30, hotel_checkin: 14, flight: 14, follow_up: 14 };
const REMINDER_TYPE = {
  visa_deadline: 'Visa', passport_expiry: 'Passport', customer_payment: 'Customer Payment', supplier_payment: 'Supplier Payment',
  hotel_checkin: 'Hotel Check-in', flight: 'Flight Departure', follow_up: 'Follow-up', general: 'Reminder'
};
function reminderPriority(e) {
  if (e.category === 'follow_up' && e.priority === 'High') return 'High';
  const n = e.remainingDays;
  if (n <= 3) return 'High';
  if (e.category === 'follow_up' && e.priority) return n <= 7 && e.priority === 'Low' ? 'Medium' : e.priority;
  if (n <= 7) return 'Medium';
  return 'Low';
}
function reminders(params = {}) {
  const db = getDb(); const today = localToday();
  const lookback = 60; const maxWindow = 90;
  const r = { from: addDays(today, -lookback), to: addDays(today, maxWindow), toX: addDays(today, maxWindow + 1) };
  const list = [];
  for (const e of buildAll(db, r, today)) {
    if (e.statusGroup === 'Cancelled' || e.statusGroup === 'Completed') continue;
    const n = e.remainingDays; let include = false;
    if (e.manual) include = e.remindDaysBefore !== null && e.remindDaysBefore !== undefined && n >= 0 && n <= e.remindDaysBefore;
    else if (e.category === 'hotel_checkin' || e.category === 'flight') include = n >= 0 && n <= REMINDER_WINDOW[e.category];
    else if (e.category === 'follow_up') include = (n <= 3 || e.priority === 'High') && n <= REMINDER_WINDOW.follow_up;
    else if (REMINDER_WINDOW[e.category]) include = n <= REMINDER_WINDOW[e.category];
    if (!include) continue;
    list.push({
      key: e.key, category: e.category, type: REMINDER_TYPE[e.category] || 'Reminder', title: e.title, who: e.customerName || e.groupName || null,
      date: e.date, remainingDays: n, priority: reminderPriority(e), status: n < 0 ? 'Overdue' : n === 0 ? 'Due Today' : 'Upcoming',
      bookingId: e.bookingId, customerId: e.customerId, links: e.links, amount: e.amount
    });
  }
  const rank = { High: 0, Medium: 1, Low: 2 };
  list.sort((a, b) => (a.remainingDays - b.remainingDays) || (rank[a.priority] - rank[b.priority]) || a.title.localeCompare(b.title));
  const limit = Math.min(Number(params.limit) || 60, 200);
  return { today, total: list.length, items: list.slice(0, limit) };
}

function filterOptions() {
  const db = getDb();
  const customers = db.prepare(`SELECT DISTINCT c.id, c.full_name AS name FROM customers c JOIN bookings b ON b.customer_id = c.id ORDER BY c.full_name LIMIT 1500`).all();
  const bookings = db.prepare(`SELECT b.id, b.booking_code AS code, c.full_name AS customer FROM bookings b LEFT JOIN customers c ON c.id = b.customer_id WHERE b.status != 'Cancelled' ORDER BY b.id DESC LIMIT 1500`).all();
  const groups = [];
  for (const type of ['Umrah', 'Hajj']) for (const g of groupRows(db, type)) groups.push({ key: `${type}:${g.id}`, label: `${type} — ${g.group_name}` });
  const destinations = db.prepare(`SELECT DISTINCT destination AS name FROM bookings WHERE destination IS NOT NULL AND destination != '' ORDER BY destination LIMIT 300`).all().map((d) => d.name);
  const users = db.prepare(`SELECT id, full_name AS name FROM users WHERE is_active = 1 ORDER BY full_name`).all();
  return { customers, bookings, groups, destinations, users };
}

// ---------------------------------------------------------------------------------------------------------------------
// manual events: create / update / delete
// ---------------------------------------------------------------------------------------------------------------------
function normalizeManual(payload = {}, existing = null) {
  const p = { ...(existing || {}), ...payload };
  const title = String(p.title || '').trim();
  if (!title) throw new Error('Event title is required.');
  if (title.length > 200) throw new Error('Event title is too long (200 characters at most).');
  const category = p.category || 'general';
  if (!CATEGORY_KEYS.includes(category)) throw new Error('Please choose a valid event category.');
  const eventDate = day(p.event_date);
  if (!isDate(eventDate)) throw new Error('A valid event date is required.');
  const endDate = p.end_date ? day(p.end_date) : null;
  if (endDate && !isDate(endDate)) throw new Error('The end date is not a valid date.');
  if (endDate && endDate < eventDate) throw new Error('The end date cannot be before the event date.');
  const rawStart = p.start_time === undefined || p.start_time === '' ? null : p.start_time;
  const rawEnd = p.end_time === undefined || p.end_time === '' ? null : p.end_time;
  const start = rawStart === null ? null : hhmm(rawStart); const end = rawEnd === null ? null : hhmm(rawEnd);
  if (rawStart !== null && !start) throw new Error('The start time is not valid (use HH:MM).');
  if (rawEnd !== null && !end) throw new Error('The end time is not valid (use HH:MM).');
  if (end && !start) throw new Error('Please enter a start time before an end time.');
  if (start && end && (!endDate || endDate === eventDate) && end <= start) throw new Error('The end time must be after the start time.');
  const priority = p.priority || 'Medium';
  if (!PRIORITIES.includes(priority)) throw new Error('Please choose a valid priority.');
  const status = p.status || 'Scheduled';
  if (!MANUAL_STATUSES.includes(status)) throw new Error('Please choose a valid status.');
  let remind = p.remind_days_before;
  if (remind === '' || remind === undefined) remind = null;
  if (remind !== null) {
    remind = Number(remind);
    if (!Number.isInteger(remind) || remind < 0 || remind > 365) throw new Error('The reminder must be 0 to 365 days before the event.');
  }
  const db = getDb();
  const customerId = p.customer_id ? Number(p.customer_id) : null;
  let bookingId = p.booking_id ? Number(p.booking_id) : null;
  if (customerId && !db.prepare('SELECT 1 FROM customers WHERE id = ?').get(customerId)) throw new Error('The selected customer does not exist.');
  let finalCustomer = customerId;
  if (bookingId) {
    const b = db.prepare('SELECT customer_id FROM bookings WHERE id = ?').get(bookingId);
    if (!b) throw new Error('The selected booking does not exist.');
    if (customerId && b.customer_id !== customerId) throw new Error('That booking belongs to a different customer.');
    finalCustomer = finalCustomer || b.customer_id;
  }
  const assigned = p.assigned_user_id ? Number(p.assigned_user_id) : null;
  if (assigned && !db.prepare('SELECT 1 FROM users WHERE id = ?').get(assigned)) throw new Error('The selected employee does not exist.');
  let groupType = p.group_type || null; let groupId = p.group_id ? Number(p.group_id) : null;
  if (!groupType || !groupId) { groupType = null; groupId = null; }
  if (groupType && !GROUP_TABLES[groupType]) throw new Error('Unknown group type.');
  return {
    title, category, event_date: eventDate, end_date: endDate, start_time: start, end_time: end, location: String(p.location || '').trim() || null,
    description: String(p.description || '').trim() || null, customer_id: finalCustomer, booking_id: bookingId, group_type: groupType, group_id: groupId,
    assigned_user_id: assigned, priority, status, remind_days_before: remind
  };
}
function assertNoDuplicate(db, n, exceptId = null) {
  const dup = db.prepare(
    `SELECT id FROM calendar_events WHERE lower(title) = lower(@title) AND event_date = @event_date AND category = @category
        AND COALESCE(start_time, '') = COALESCE(@start_time, '') AND COALESCE(customer_id, 0) = COALESCE(@customer_id, 0) AND COALESCE(booking_id, 0) = COALESCE(@booking_id, 0)
        AND id != @except`
  ).get({ ...n, except: exceptId || 0 });
  if (dup) throw new Error('An identical event already exists on that date.');
}

function create(payload) {
  const db = getDb(); const n = normalizeManual(payload);
  assertNoDuplicate(db, n);
  const id = db.prepare(
    `INSERT INTO calendar_events (title, category, event_date, end_date, start_time, end_time, location, description, customer_id, booking_id, group_type, group_id, assigned_user_id, priority, status, remind_days_before, created_by)
     VALUES (@title, @category, @event_date, @end_date, @start_time, @end_time, @location, @description, @customer_id, @booking_id, @group_type, @group_id, @assigned_user_id, @priority, @status, @remind_days_before, @created_by)`
  ).run({ ...n, created_by: currentUserId() }).lastInsertRowid;
  audit('Calendar Event Created', 'calendar_event', id, `${n.title} on ${n.event_date}`);
  return { id: Number(id), key: `manual:${id}` };
}

function manualRow(db, key) {
  const k = parseKey(key);
  if (k.src !== 'manual' || !k.id) throw new Error('Only events you created yourself can be edited here. Use Reschedule or Change Status, or open the original record.');
  const row = db.prepare('SELECT * FROM calendar_events WHERE id = ?').get(k.id);
  if (!row) throw new Error('That event no longer exists.');
  return row;
}
function update(key, payload) {
  const db = getDb(); const row = manualRow(db, key);
  const n = normalizeManual(payload, row);
  assertNoDuplicate(db, n, row.id);
  db.prepare(
    `UPDATE calendar_events SET title=@title, category=@category, event_date=@event_date, end_date=@end_date, start_time=@start_time, end_time=@end_time, location=@location, description=@description,
        customer_id=@customer_id, booking_id=@booking_id, group_type=@group_type, group_id=@group_id, assigned_user_id=@assigned_user_id, priority=@priority, status=@status,
        remind_days_before=@remind_days_before, updated_at=datetime('now') WHERE id=@id`
  ).run({ ...n, id: row.id });
  audit('Calendar Event Updated', 'calendar_event', row.id, `${n.title} on ${n.event_date}`);
  return { success: true };
}

function locate(key) {
  const k = parseKey(key);
  if (!k.src || !Number.isFinite(k.id)) throw new Error('That event could not be found.');
  const only = { src: k.src, a: k.a, id: k.id };
  const today = localToday();
  const found = buildAll(getDb(), { from: '1970-01-01', to: '2999-12-31', toX: '3000-01-01' }, today, only).find((e) => e.key === k.raw);
  if (!found) throw new Error('That event no longer exists - it may have been changed or deleted. Please refresh.');
  return found;
}

function remove(key) {
  const db = getDb(); const k = parseKey(key);
  if (k.src === 'manual') {
    const row = manualRow(db, key);
    db.prepare('DELETE FROM calendar_events WHERE id = ?').run(row.id);
    audit('Calendar Event Deleted', 'calendar_event', row.id, `${row.title} on ${row.event_date}`);
    return { success: true };
  }
  const e = locate(key);
  if (!e.canDelete) throw new Error('This event comes from another record and cannot be deleted from the calendar. Change its status to Cancelled, or open the original record.');
  if (k.src === 'followup') return require('./followUpService').remove(k.id);
  if (k.src === 'task') return require('./taskService').remove(k.id);
  if (k.src === 'deadline') return require('./deadlineService').remove(k.id);
  throw new Error('This event cannot be deleted from the calendar.');
}

// ---------------------------------------------------------------------------------------------------------------------
// reschedule / status / reminder: write to the SOURCE record through its own service
// ---------------------------------------------------------------------------------------------------------------------
function reschedule(key, payload = {}) {
  const db = getDb(); const k = parseKey(key); const e = locate(key);
  if (!e.canReschedule) throw new Error('This event follows a date on another record and cannot be moved from the calendar. Open the original record to change it.');
  const date = day(payload.date);
  if (!isDate(date)) throw new Error('Please choose a valid new date.');
  const timeGiven = payload.time !== undefined && payload.time !== '';
  const time = timeGiven ? hhmm(payload.time) : null;
  if (timeGiven && !time) throw new Error('The time is not valid (use HH:MM).');
  const clearTime = payload.time === '' || payload.time === null;

  switch (k.src) {
    case 'flight': {
      const f = db.prepare('SELECT * FROM flights WHERE id = ?').get(k.id);
      const delta = daysBetween(day(f.departure_date), date);
      const arrival = f.arrival_date ? addDays(day(f.arrival_date), delta) : f.arrival_date; // the flight keeps its length: arrival moves with departure
      const timeChanged = timeGiven && time !== hhmm(f.departure_time);
      // a changed departure time makes the stored duration stale; clearing it lets the flight service work it out again from the airports
      require('./flightService').update(k.id, { ...f, departure_date: date, arrival_date: arrival, departure_time: timeGiven ? time : f.departure_time, duration_minutes: timeChanged ? null : f.duration_minutes });
      break;
    }
    case 'hotel_in': { const h = db.prepare('SELECT * FROM hotels WHERE id = ?').get(k.id); require('./hotelService').update(k.id, { ...h, check_in: date }); break; }
    case 'hotel_out': { const h = db.prepare('SELECT * FROM hotels WHERE id = ?').get(k.id); require('./hotelService').update(k.id, { ...h, check_out: date }); break; }
    case 'transport': { const x = db.prepare('SELECT * FROM transportation WHERE id = ?').get(k.id); require('./transportationService').update(k.id, { ...x, pickup_date: date, pickup_time: timeGiven ? time : x.pickup_time }); break; }
    case 'group_dep': case 'group_ret': {
      const t = GROUP_TABLES[k.a === 'hajj' ? 'Hajj' : 'Umrah']; const svc = k.a === 'hajj' ? require('./hajjService') : require('./umrahService');
      const g = db.prepare(`SELECT * FROM ${t.table} WHERE id = ?`).get(k.id);
      svc.groups.update(k.id, { group_name: g.group_name, departure_date: k.src === 'group_dep' ? date : g.departure_date, return_date: k.src === 'group_ret' ? date : g.return_date });
      break;
    }
    case 'deadline': require('./deadlineService').update(k.id, { due_date: date }); break;
    case 'followup': require('./followUpService').update(k.id, { follow_up_date: date, ...(timeGiven ? { reminder_time: time } : clearTime ? { reminder_time: null } : {}) }); break;
    case 'task': require('./taskService').update(k.id, { due_date: date }); break;
    case 'inv_due': db.prepare("UPDATE invoices SET due_date = ?, updated_at = datetime('now') WHERE id = ?").run(date, k.id); audit('Invoice Due Date Changed', 'invoice', k.id, `Due date moved to ${date} from the Travel Calendar`); break;
    case 'sinv_due': db.prepare("UPDATE supplier_invoices SET due_date = ?, updated_at = datetime('now') WHERE id = ?").run(date, k.id); audit('Supplier Invoice Due Date Changed', 'supplier_invoice', k.id, `Due date moved to ${date} from the Travel Calendar`); break;
    case 'manual': {
      const row = manualRow(db, key);
      const move = {};
      if (row.end_date) move.end_date = addDays(row.end_date, daysBetween(row.event_date, date)); // a multi-day event keeps its length
      update(key, { event_date: date, ...move, ...(timeGiven ? { start_time: time, end_time: row.end_time && row.start_time ? shiftEnd(row, time) : row.end_time } : clearTime ? { start_time: null, end_time: null } : {}) });
      break;
    }
    default: throw new Error('This event cannot be moved from the calendar.');
  }
  if (k.src !== 'manual') audit('Calendar Reschedule', 'calendar', k.id, `${e.title}: ${e.date} → ${date}${timeGiven ? ` ${time}` : ''}`);
  return { success: true, key: e.key };
}
function shiftEnd(row, newStart) {
  const toMin = (t) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3, 5));
  const len = toMin(row.end_time) - toMin(row.start_time);
  const end = toMin(newStart) + len;
  return end > 0 && end < 24 * 60 ? `${pad(Math.floor(end / 60))}:${pad(end % 60)}` : null;
}

function setStatus(key, status) {
  const db = getDb(); const k = parseKey(key); const e = locate(key);
  if (!e.statuses.length) throw new Error('This event\'s status comes from the original record and cannot be changed here.');
  if (!e.statuses.includes(status)) throw new Error(`"${status}" is not a valid status for this event.`);
  switch (k.src) {
    case 'flight': { const f = db.prepare('SELECT * FROM flights WHERE id = ?').get(k.id); require('./flightService').update(k.id, { ...f, status }); break; }
    case 'hotel_in': case 'hotel_out': { const h = db.prepare('SELECT * FROM hotels WHERE id = ?').get(k.id); require('./hotelService').update(k.id, { ...h, status }); break; }
    case 'transport': { const x = db.prepare('SELECT * FROM transportation WHERE id = ?').get(k.id); require('./transportationService').update(k.id, { ...x, status }); break; }
    case 'deadline': require('./deadlineService').markStatus(k.id, status); break;
    case 'followup': require('./followUpService').markStatus(k.id, status); break;
    case 'task': require('./taskService').markStatus(k.id, status); break;
    case 'manual': manualRow(db, key); db.prepare("UPDATE calendar_events SET status = ?, updated_at = datetime('now') WHERE id = ?").run(status, k.id); audit('Calendar Event Status', 'calendar_event', k.id, `${e.title}: ${status}`); break;
    default: throw new Error('This event\'s status cannot be changed here.');
  }
  if (k.src !== 'manual') audit('Calendar Status Change', 'calendar', k.id, `${e.title}: ${e.status} → ${status}`);
  return { success: true };
}

/** A manual event keeps its own reminder setting; any other event gets a follow-up (the app's existing reminder record) on the reminder day. */
function addReminder(key, payload = {}) {
  const db = getDb(); const k = parseKey(key); const e = locate(key);
  const days = Number(payload.daysBefore === undefined || payload.daysBefore === '' ? 1 : payload.daysBefore);
  if (!Number.isInteger(days) || days < 0 || days > 365) throw new Error('The reminder must be 0 to 365 days before the event.');
  if (k.src === 'manual') { manualRow(db, key); db.prepare("UPDATE calendar_events SET remind_days_before = ?, updated_at = datetime('now') WHERE id = ?").run(days, k.id); return { success: true, mode: 'manual' }; }
  const remindOn = addDays(e.date, -days);
  if (remindOn < localToday()) throw new Error('That reminder date has already passed. Choose fewer days before the event.');
  const autoKey = `calrem:${e.key}:${days}`;
  if (db.prepare('SELECT 1 FROM follow_ups WHERE auto_key = ?').get(autoKey)) throw new Error('That reminder already exists for this event.');
  const note = String(payload.note || '').trim();
  const id = db.prepare(
    `INSERT INTO follow_ups (follow_up_date, customer_id, booking_id, assigned_user_id, priority, purpose, notes, contact_name, status, auto_key)
     VALUES (?, ?, ?, ?, 'Medium', 'Reminder', ?, ?, 'Pending', ?)`
  ).run(remindOn, e.customerId || null, e.bookingId || null, currentUserId(), `Reminder for: ${e.title} (${e.date}).${note ? ` ${note}` : ''}`, e.customerId || e.bookingId ? null : e.title.slice(0, 80), autoKey).lastInsertRowid;
  audit('Calendar Reminder Added', 'follow_up', id, `${e.title}: reminder ${days} day(s) before, on ${remindOn}`);
  return { success: true, mode: 'follow_up', id: Number(id), date: remindOn };
}

module.exports = {
  CATEGORY_KEYS, MANUAL_STATUSES, PRIORITIES, STATUS_FILTERS,
  events, stats, reminders, filterOptions, create, update, remove, reschedule, setStatus, addReminder,
  // exported for tests
  _internal: { localToday, addDays, daysBetween, groupStatus, parseKey, locate }
};
