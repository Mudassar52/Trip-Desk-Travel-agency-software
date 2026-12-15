const crypto = require('crypto');
const { getDb } = require('../../src/database/db');
const { makeCrudService } = require('./genericCrud');
const { assertValidDate } = require('./validation');
const ft = require('./flightTime');
const { bookingPeople } = require('./bookingMembers');

const STATUSES = ['Confirmed', 'Pending', 'Ticketed', 'Cancelled', 'Completed', 'Rescheduled'];
const TRIP_TYPES = ['One Way', 'Round Trip', 'Multi-city'];
const LEG_TYPES = ['Outbound', 'Return', 'Connecting'];
const CLASSES = ['Economy', 'Premium Economy', 'Business', 'First'];
const STOPS = ['Direct', '1 Stop', '2 Stops'];
const PASSENGER_TYPES = ['Adult', 'Child', 'Infant'];

const FIELDS = [
  'booking_id', 'airline', 'flight_number', 'pnr', 'departure_airport', 'arrival_airport',
  'departure_date', 'departure_time', 'arrival_date', 'arrival_time', 'class',
  'ticket_number', 'status', 'notes', 'supplier_id', 'package_component_id',
  'cost', 'selling_price', 'baggage', 'seat', 'booking_reference',
  // round trip / multi-city
  'trip_type', 'leg_type', 'trip_group_id', 'leg_order',
  // full leg details
  'currency', 'departure_terminal', 'arrival_terminal', 'duration_minutes', 'stops', 'layover_airport', 'layover_duration',
  'fare_type', 'baggage_checked_kg', 'baggage_cabin_kg', 'meal', 'aircraft_type',
  'adult_count', 'child_count', 'infant_count', 'adult_fare', 'child_fare', 'infant_fare'
];
const MONEY = ['cost', 'selling_price', 'adult_fare', 'child_fare', 'infant_fare'];
const COUNTS = ['adult_count', 'child_count', 'infant_count'];
const NULLABLE_NUMBERS = ['baggage_checked_kg', 'baggage_cabin_kg', 'duration_minutes', 'leg_order'];

const isBlank = (v) => v === undefined || v === null || String(v).trim() === '';

function validate(payload) {
  if (!payload.flight_number || !String(payload.flight_number).trim()) {
    throw new Error('Flight number is required.');
  }
  assertValidDate(payload.departure_date, 'Departure date');
  assertValidDate(payload.arrival_date, 'Arrival date');
  if (payload.departure_date && payload.arrival_date) {
    const dep = String(payload.departure_date).slice(0, 10);
    const arr = String(payload.arrival_date).slice(0, 10);
    const start = ft.flightInstant(payload, 'departure'), end = ft.flightInstant(payload, 'arrival');
    if (start != null && end != null) {
      if (end <= start) throw Error('Arrival must be after departure in airport local time. Check both dates.');
    } else if (arr < dep || (arr === dep && payload.arrival_time && payload.departure_time && payload.arrival_time < payload.departure_time)) {
      throw Error('Check flight dates and times. Select airport codes for time zone conversion.');
    }
  }
  if (!isBlank(payload.trip_type) && !TRIP_TYPES.includes(payload.trip_type)) throw new Error('Please select a valid trip type.');
  if (!isBlank(payload.leg_type) && !LEG_TYPES.includes(payload.leg_type)) throw new Error('Please select a valid leg type.');
  if (!isBlank(payload.stops) && !STOPS.includes(payload.stops)) throw new Error('Stops must be Direct, 1 Stop or 2 Stops.');
  for (const f of [...MONEY, ...COUNTS, 'baggage_checked_kg', 'baggage_cabin_kg']) {
    if (!isBlank(payload[f]) && (!Number.isFinite(Number(payload[f])) || Number(payload[f]) < 0)) {
      throw new Error(`${f.replace(/_/g, ' ')} cannot be negative or non-numeric.`);
    }
  }
  if (!isBlank(payload.duration_minutes) && (!Number.isFinite(Number(payload.duration_minutes)) || Number(payload.duration_minutes) <= 0)) {
    throw new Error('Duration must be a positive number of minutes.');
  }
}

/** Clean a payload before it is stored: numbers as numbers, duration worked out when it can be, old baggage text kept in step. */
function normalize(payload) {
  const p = { ...payload };
  for (const f of MONEY) if (p[f] !== undefined) p[f] = isBlank(p[f]) ? 0 : Number(p[f]);
  for (const f of COUNTS) if (p[f] !== undefined) p[f] = isBlank(p[f]) ? 0 : Math.round(Number(p[f]));
  for (const f of NULLABLE_NUMBERS) if (p[f] !== undefined) p[f] = isBlank(p[f]) ? null : Number(p[f]);
  if (p.leg_order !== undefined && p.leg_order !== null) p.leg_order = Math.round(p.leg_order);
  for (const f of ['trip_type', 'leg_type', 'stops', 'trip_group_id', 'currency', 'class', 'status']) if (p[f] === '') p[f] = null;
  // duration: typed by hand wins; otherwise worked out from the airports' time zones (only when both are known)
  if (p.duration_minutes === undefined || p.duration_minutes === null) {
    const d = ft.durationMinutes(p);
    if (d !== null) p.duration_minutes = d;
  }
  // the older single "baggage" text: fill it from the kg fields so earlier screens and vouchers still show something
  if (isBlank(p.baggage) && (p.baggage_checked_kg || p.baggage_cabin_kg)) {
    const bits = [];
    if (p.baggage_checked_kg) bits.push(`${p.baggage_checked_kg} kg checked`);
    if (p.baggage_cabin_kg) bits.push(`${p.baggage_cabin_kg} kg cabin`);
    p.baggage = bits.join(' + ');
  }
  return p;
}

const crud = makeCrudService('flights', FIELDS, { validate, recordLabelField: 'flight_number' });

function create(payload) {
  const res = crud.create(normalize(payload));
  return { id: res.id };
}

function update(id, payload) {
  return crud.update(id, normalize(payload));
}

// ---------------------------------------------------------------------------------------------------------------------
// Lists: customer-first (booking holder + passenger count), richer search, filters. One row per flight leg.
// ---------------------------------------------------------------------------------------------------------------------
const FROM_JOINS = `FROM flights f
  LEFT JOIN bookings b ON b.id = f.booking_id
  LEFT JOIN customers c ON c.id = b.customer_id
  LEFT JOIN suppliers s ON s.id = f.supplier_id`;

const SELECT_COLS = `f.*, b.booking_code, b.customer_id AS customer_id, b.number_of_passengers, c.full_name AS customer_name,
  s.name AS supplier_name,
  ((SELECT COUNT(*) FROM flight_travellers x WHERE x.flight_id = f.id)
    + CASE WHEN f.booking_id IS NULL THEN 0 WHEN EXISTS (SELECT 1 FROM flight_lead_passengers l WHERE l.flight_id = f.id AND l.on_flight = 0) THEN 0 ELSE 1 END) AS passengers_on_flight`;

function buildWhere({ search, status, airline, from, to, dateFrom, dateTo, bookingId } = {}) {
  const conditions = [];
  const params = {};
  if (search && String(search).trim()) {
    conditions.push(`(f.flight_number LIKE @q OR f.airline LIKE @q OR f.pnr LIKE @q OR f.ticket_number LIKE @q OR f.booking_reference LIKE @q
      OR c.full_name LIKE @q OR c.passport_number LIKE @q OR b.booking_code LIKE @q
      OR EXISTS (SELECT 1 FROM booking_travellers bt JOIN travellers t ON t.id = bt.traveller_id
                 WHERE bt.booking_id = f.booking_id AND (t.full_name LIKE @q OR t.passport_number LIKE @q)))`);
    params.q = `%${String(search).trim()}%`;
  }
  if (status) { conditions.push('f.status = @status'); params.status = status; }
  if (airline) { conditions.push('f.airline LIKE @airline'); params.airline = `%${String(airline).trim()}%`; }
  // airports are stored as codes ("LHE"), but people type a city too ("Lahore"): a known city name also matches its code
  const codeFor = (text) => { const t = String(text).trim().toLowerCase(); const hit = Object.entries(ft.AIRPORT_TZ).find(([, v]) => v[0].toLowerCase() === t); return hit ? hit[0] : String(text).trim(); };
  if (from) { conditions.push('(f.departure_airport LIKE @from OR f.departure_airport LIKE @fromCode)'); params.from = `%${String(from).trim()}%`; params.fromCode = `%${codeFor(from)}%`; }
  if (to) { conditions.push('(f.arrival_airport LIKE @to OR f.arrival_airport LIKE @toCode)'); params.to = `%${String(to).trim()}%`; params.toCode = `%${codeFor(to)}%`; }
  if (dateFrom) { conditions.push('f.departure_date >= @dateFrom'); params.dateFrom = String(dateFrom).slice(0, 10); }
  if (dateTo) { conditions.push('f.departure_date <= @dateTo'); params.dateTo = String(dateTo).slice(0, 10); }
  if (bookingId) { conditions.push('f.booking_id = @bookingId'); params.bookingId = bookingId; }
  return { where: conditions.length ? `WHERE ${conditions.join(' AND ')}` : '', params };
}

function list(opts = {}) {
  const { page = 1, pageSize = 20 } = opts;
  const db = getDb();
  const { where, params } = buildWhere(opts);
  const total = db.prepare(`SELECT COUNT(*) AS c ${FROM_JOINS} ${where}`).get(params).c;
  const offset = (Math.max(1, page) - 1) * pageSize;
  const rows = db
    .prepare(`SELECT ${SELECT_COLS} ${FROM_JOINS} ${where} ORDER BY f.created_at DESC, f.id DESC LIMIT @limit OFFSET @offset`)
    .all({ ...params, limit: pageSize, offset });
  return { rows, total, page, pageSize };
}

const GROUP_KEY = `COALESCE(f.trip_group_id, 'F' || f.id)`;

/**
 * The same list as trips: a round trip / multi-city is ONE entry holding all its legs; a single flight is a trip of one.
 * A trip is listed when any of its legs matches the filters, and it always shows ALL its legs.
 */
function listTrips(opts = {}) {
  const { page = 1, pageSize = 15 } = opts;
  const db = getDb();
  const { where, params } = buildWhere(opts);
  const total = db.prepare(`SELECT COUNT(DISTINCT ${GROUP_KEY}) AS c ${FROM_JOINS} ${where}`).get(params).c;
  const offset = (Math.max(1, page) - 1) * pageSize;
  const keys = db.prepare(
    `SELECT ${GROUP_KEY} AS gkey, MAX(f.created_at) AS last_created, MAX(f.id) AS last_id ${FROM_JOINS} ${where}
     GROUP BY gkey ORDER BY last_created DESC, last_id DESC LIMIT @limit OFFSET @offset`
  ).all({ ...params, limit: pageSize, offset }).map((k) => k.gkey);

  const trips = keys.map((gkey) => {
    const legs = gkey.startsWith('TG-')
      ? db.prepare(`SELECT ${SELECT_COLS} ${FROM_JOINS} WHERE f.trip_group_id = ? ORDER BY COALESCE(f.leg_order, 99), f.departure_date, f.id`).all(gkey)
      : db.prepare(`SELECT ${SELECT_COLS} ${FROM_JOINS} WHERE f.id = ?`).all(Number(gkey.slice(1)));
    const first = legs[0] || {};
    return {
      key: gkey,
      trip_group_id: gkey.startsWith('TG-') ? gkey : null,
      trip_type: first.trip_type || (legs.length > 1 ? 'Round Trip' : null),
      booking_id: first.booking_id || null,
      booking_code: first.booking_code || null,
      customer_id: first.customer_id || null,
      customer_name: first.customer_name || null,
      number_of_passengers: first.number_of_passengers || null,
      legs
    };
  });
  return { rows: trips, total, page, pageSize };
}

/** The four counters on top of the Flights page (counts flight legs; cancelled flights never count as "flying"). */
function stats() {
  const db = getDb();
  const ymd = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  const now = new Date();
  const today = ymd(now);
  const day1 = ymd(new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1));
  const day7 = ymd(new Date(now.getFullYear(), now.getMonth(), now.getDate() + 7));
  const one = (sql, ...a) => db.prepare(sql).get(...a).c;
  return {
    today: one(`SELECT COUNT(*) AS c FROM flights WHERE departure_date = ? AND COALESCE(status,'') <> 'Cancelled'`, today),
    next7: one(`SELECT COUNT(*) AS c FROM flights WHERE departure_date BETWEEN ? AND ? AND COALESCE(status,'') <> 'Cancelled'`, day1, day7),
    pending: one(`SELECT COUNT(*) AS c FROM flights WHERE status = 'Pending'`),
    cancelled: one(`SELECT COUNT(*) AS c FROM flights WHERE status = 'Cancelled'`),
    total: one('SELECT COUNT(*) AS c FROM flights')
  };
}

function listByBooking(bookingId) {
  const db = getDb();
  return db.prepare('SELECT * FROM flights WHERE booking_id = ? ORDER BY departure_date, COALESCE(leg_order, 99), id').all(bookingId);
}

/** One flight with its booking holder, supplier, every leg of its trip and its passengers (for the detail drawer / itinerary). */
function getDetail(flightId) {
  const db = getDb();
  const f = db.prepare(`SELECT ${SELECT_COLS}, c.phone AS customer_phone, c.passport_number AS customer_passport ${FROM_JOINS} WHERE f.id = ?`).get(flightId);
  if (!f) throw new Error('Flight not found.');
  const legs = f.trip_group_id
    ? db.prepare(`SELECT ${SELECT_COLS} ${FROM_JOINS} WHERE f.trip_group_id = ? ORDER BY COALESCE(f.leg_order, 99), f.departure_date, f.id`).all(f.trip_group_id)
    : [f];
  return { ...f, legs, members: listMembers(flightId).members };
}

// ---------------------------------------------------------------------------------------------------------------------
// Trips: one Save creates every leg (round trip = outbound + return), all on the same booking.
// ---------------------------------------------------------------------------------------------------------------------
const newGroupId = () => `TG-${crypto.randomBytes(5).toString('hex').toUpperCase()}`;
const legLabel = (tripType, i) => (tripType === 'Round Trip' ? (i === 0 ? 'Outbound flight' : 'Return flight') : `Flight ${i + 1}`);
const legTypeFor = (tripType, i) => (tripType === 'Round Trip' ? (i === 0 ? 'Outbound' : 'Return') : (i === 0 ? 'Outbound' : 'Connecting'));

/** Checks an ordered list of legs for a trip type. Throws on errors, returns warnings (never blocks on those). */
function checkTrip(tripType, legs) {
  if (!TRIP_TYPES.includes(tripType)) throw new Error('Please choose One Way, Round Trip or Multi-city.');
  if (!Array.isArray(legs) || !legs.length) throw new Error('Add at least one flight.');
  if (tripType === 'One Way' && legs.length !== 1) throw new Error('A one-way trip has exactly one flight.');
  if (tripType === 'Round Trip' && legs.length !== 2) throw new Error('A round trip has an outbound flight and a return flight.');
  if (tripType === 'Multi-city' && legs.length < 2) throw new Error('A multi-city trip needs at least two flights.');
  legs.forEach((leg, i) => {
    try { validate(leg); } catch (e) { throw new Error(`${legLabel(tripType, i)}: ${e.message}`); }
  });
  const warnings = [];
  for (let i = 1; i < legs.length; i += 1) {
    const prev = legs[i - 1];
    const cur = legs[i];
    const prevDay = String(prev.departure_date || '').slice(0, 10);
    const prevArr = String(prev.arrival_date || '').slice(0, 10);
    const curDay = String(cur.departure_date || '').slice(0, 10);
    const landed = ft.flightInstant(prev, 'arrival'), depart = ft.flightInstant(cur, 'departure');
    const known = landed != null && depart != null;
    if (known && depart < landed) throw Error('The next flight cannot leave before the previous flight lands.');
    if (!known && curDay && prevDay && curDay < prevDay) {
      throw new Error(tripType === 'Round Trip'
        ? 'The return date cannot be before the outbound date.'
        : `${legLabel(tripType, i)} departs on ${curDay}, before the previous flight (${prevDay}).`);
    }
    if (!known && curDay && prevArr && curDay < prevArr) {
      throw new Error(tripType === 'Round Trip'
        ? 'The return flight cannot leave before the outbound flight has landed.'
        : `${legLabel(tripType, i)} departs before the previous flight lands (${prevArr}).`);
    }
    if (tripType === 'Round Trip') {
      const a = ft.airportCode(prev.arrival_airport);
      const d = ft.airportCode(cur.departure_airport);
      if (a && d && a !== d) warnings.push(`The return flight leaves from ${d}, but the outbound flight arrives at ${a}. Saved anyway - check it is intended.`);
    }
  }
  return warnings;
}

/** Puts the booking's people on a flight: 'all' = every named traveller (the lead is on by default), or a list of traveller ids. */
function seatPeople(flightId, which) {
  if (which === 'all') addAllFromBooking(flightId, { allLegs: false });
  else if (Array.isArray(which)) for (const id of which) addTraveller(flightId, Number(id), { allLegs: false });
}

function createTrip(payload = {}) {
  const tripType = payload.trip_type || (payload.legs && payload.legs.length > 1 ? 'Round Trip' : 'One Way');
  const legsIn = (payload.legs || []).map((l) => ({ ...(payload.common || {}), ...l, ...(payload.booking_id ? { booking_id: payload.booking_id } : {}) }));
  const prepared = legsIn.map((l) => normalize(l));
  const warnings = checkTrip(tripType, prepared);
  const db = getDb();
  const group = prepared.length > 1 ? newGroupId() : null;
  const ids = [];
  db.transaction(() => {
    prepared.forEach((leg, i) => {
      const row = { ...leg, trip_type: tripType, leg_type: legTypeFor(tripType, i), trip_group_id: group, leg_order: i + 1 };
      ids.push(crud.create(row).id);
    });
    if (payload.travellers) for (const id of ids) seatPeople(id, payload.travellers);
  })();
  return { ids, id: ids[0], trip_group_id: group, trip_type: tripType, warnings };
}

function copyPeople(db, fromFlightId, toFlightId) {
  db.prepare('INSERT OR IGNORE INTO flight_travellers (flight_id, traveller_id, passenger_type) SELECT ?, traveller_id, passenger_type FROM flight_travellers WHERE flight_id = ?').run(toFlightId, fromFlightId);
  const lead = db.prepare('SELECT on_flight, passenger_type FROM flight_lead_passengers WHERE flight_id = ?').get(fromFlightId);
  if (lead && !lead.on_flight) db.prepare('INSERT OR IGNORE INTO flight_lead_passengers (flight_id, on_flight, passenger_type) VALUES (?, 0, ?)').run(toFlightId, lead.passenger_type);
}

/**
 * Edit a whole trip in one go. legs: [{ id?, ...fields }] in order (no id = a new leg), removed_ids: legs to delete.
 * New legs get the people already on the trip's first remaining flight (not their tickets / seats).
 */
function updateTrip(payload = {}) {
  const db = getDb();
  const anchor = payload.flight_id
    ? db.prepare('SELECT id, trip_group_id, booking_id FROM flights WHERE id = ?').get(payload.flight_id)
    : db.prepare('SELECT id, trip_group_id, booking_id FROM flights WHERE trip_group_id = ? ORDER BY id LIMIT 1').get(payload.trip_group_id);
  if (!anchor) throw new Error('Trip not found.');
  const existing = anchor.trip_group_id
    ? db.prepare('SELECT * FROM flights WHERE trip_group_id = ?').all(anchor.trip_group_id)
    : db.prepare('SELECT * FROM flights WHERE id = ?').all(anchor.id);
  const existingIds = new Set(existing.map((r) => r.id));
  const removed = (payload.removed_ids || []).map(Number).filter((id) => existingIds.has(id));
  const legsIn = (payload.legs || []).map((l) => ({ ...(payload.common || {}), ...l, booking_id: payload.booking_id !== undefined ? payload.booking_id : anchor.booking_id }));
  for (const l of legsIn) if (l.id && !existingIds.has(Number(l.id))) throw new Error('A flight in this trip no longer exists. Close the form and open it again.');
  const tripType = payload.trip_type || existing[0].trip_type || (legsIn.length > 1 ? 'Round Trip' : 'One Way');
  const prepared = legsIn.map((l) => ({ ...normalize(l), id: l.id ? Number(l.id) : undefined }));
  const warnings = checkTrip(tripType, prepared);
  const group = prepared.length > 1 ? (anchor.trip_group_id || newGroupId()) : null;
  const keeper = existing.find((r) => !removed.includes(r.id));

  db.transaction(() => {
    for (const id of removed) crud.remove(id);
    prepared.forEach((leg, i) => {
      const row = { ...leg, trip_type: tripType, leg_type: legTypeFor(tripType, i), trip_group_id: group, leg_order: i + 1 };
      delete row.id;
      if (leg.id) crud.update(leg.id, row);
      else {
        const newId = crud.create(row).id;
        if (keeper) copyPeople(db, keeper.id, newId);
        else if (payload.travellers) seatPeople(newId, payload.travellers);
      }
    });
  })();
  return { success: true, trip_group_id: group, warnings };
}

/** Delete one flight. If it was part of a trip the rest of the trip stays, renumbered (a lone leg becomes a one-way flight). */
function remove(id) {
  const db = getDb();
  const f = db.prepare('SELECT id, trip_group_id FROM flights WHERE id = ?').get(id);
  const res = crud.remove(id);
  require('./groupLinkService').detachFlight(db, id);
  if (f && f.trip_group_id) normaliseGroup(db, f.trip_group_id);
  return res;
}

function normaliseGroup(db, groupId) {
  const legs = db.prepare('SELECT id FROM flights WHERE trip_group_id = ? ORDER BY COALESCE(leg_order, 99), departure_date, id').all(groupId);
  if (legs.length === 1) {
    db.prepare(`UPDATE flights SET trip_group_id = NULL, trip_type = 'One Way', leg_order = 1 WHERE id = ?`).run(legs[0].id);
  } else {
    legs.forEach((l, i) => db.prepare('UPDATE flights SET leg_order = ? WHERE id = ?').run(i + 1, l.id));
  }
}

/** Delete every flight of a trip. */
function removeTrip(groupId) {
  const db = getDb();
  if (!groupId) throw new Error('Trip not found.');
  const ids = db.prepare('SELECT id FROM flights WHERE trip_group_id = ?').all(groupId).map((r) => r.id);
  if (!ids.length) throw new Error('Trip not found.');
  db.transaction(() => { for (const id of ids) crud.remove(id); })();
  return { success: true, deleted: ids.length };
}

// ---------------------------------------------------------------------------------------------------------------------
// Passengers. Customers added by hand (flight_passengers) are unchanged. The booking's own people are flight_travellers
// (+ the lead, kept in flight_lead_passengers). Adding someone to a trip puts them on every leg unless told otherwise.
// ---------------------------------------------------------------------------------------------------------------------
function listPassengers(flightId) {
  const db = getDb();
  return db
    .prepare(
      `SELECT fp.id AS membership_id, c.id AS customer_id, c.full_name, c.phone, c.passport_number
       FROM flight_passengers fp JOIN customers c ON c.id = fp.customer_id
       WHERE fp.flight_id = ? ORDER BY fp.id ASC`
    )
    .all(flightId);
}

function addPassenger(flightId, customerId) {
  const db = getDb();
  const existing = db.prepare('SELECT id FROM flight_passengers WHERE flight_id = ? AND customer_id = ?').get(flightId, customerId);
  if (existing) throw new Error('This customer is already on the flight.');
  db.prepare('INSERT INTO flight_passengers (flight_id, customer_id) VALUES (?, ?)').run(flightId, customerId);
  return { success: true };
}

function removePassenger(membershipId) {
  const db = getDb();
  db.prepare('DELETE FROM flight_passengers WHERE id = ?').run(membershipId);
  return { success: true };
}

function listTravellers(flightId) {
  return getDb().prepare(
    `SELECT ft.id AS membership_id, t.id AS traveller_id, t.full_name, t.relationship, t.passport_number,
            ft.ticket_number, ft.seat, ft.baggage, ft.meal, ft.passenger_type, ft.e_ticket
     FROM flight_travellers ft JOIN travellers t ON t.id = ft.traveller_id WHERE ft.flight_id = ? ORDER BY ft.id`
  ).all(flightId);
}

function requireFlight(db, flightId) {
  const f = db.prepare('SELECT id, booking_id, trip_group_id FROM flights WHERE id = ?').get(flightId);
  if (!f) throw new Error('Flight not found.');
  return f;
}

const otherLegs = (db, f) => (f.trip_group_id ? db.prepare('SELECT id FROM flights WHERE trip_group_id = ? AND id <> ?').all(f.trip_group_id, f.id).map((r) => r.id) : []);

function addTraveller(flightId, travellerId, options = {}) {
  const db = getDb();
  const f = requireFlight(db, flightId);
  if (f.booking_id) {
    const onBooking = db.prepare('SELECT id FROM booking_travellers WHERE booking_id = ? AND traveller_id = ?').get(f.booking_id, travellerId);
    if (!onBooking) throw new Error('Add this person to the booking (Travellers) first.');
  }
  if (db.prepare('SELECT id FROM flight_travellers WHERE flight_id = ? AND traveller_id = ?').get(flightId, travellerId)) {
    throw new Error('This traveller is already on the flight.');
  }
  db.transaction(() => {
    db.prepare('INSERT INTO flight_travellers (flight_id, traveller_id) VALUES (?, ?)').run(flightId, travellerId);
    if (options.allLegs !== false) {
      const ins = db.prepare('INSERT OR IGNORE INTO flight_travellers (flight_id, traveller_id) VALUES (?, ?)');
      for (const id of otherLegs(db, f)) ins.run(id, travellerId);
    }
  })();
  return { success: true };
}

/** One click: put every traveller of the flight's booking on this flight - and on the other legs of its trip (people already on one are skipped). */
function addAllFromBooking(flightId, options = {}) {
  const db = getDb();
  const f = requireFlight(db, flightId);
  if (!f.booking_id) throw new Error('This flight is not linked to a booking.');
  const ids = bookingPeople(db, f.booking_id).travellers.map((t) => t.id); // the lead is on the flight already (see listMembers)
  const ins = db.prepare('INSERT OR IGNORE INTO flight_travellers (flight_id, traveller_id) VALUES (?, ?)');
  let added = 0;
  db.transaction(() => {
    for (const id of ids) added += ins.run(flightId, id).changes;
    if (options.allLegs !== false) for (const legId of otherLegs(db, f)) for (const id of ids) ins.run(legId, id);
  })();
  return { added, total: ids.length };
}

/** Take one person off a flight. With allLegs the same person is taken off every leg of the trip. */
function removeTraveller(membershipId, options = {}) {
  const db = getDb();
  const m = db.prepare('SELECT flight_id, traveller_id FROM flight_travellers WHERE id = ?').get(membershipId);
  if (m && options.allLegs) {
    const f = db.prepare('SELECT id, trip_group_id FROM flights WHERE id = ?').get(m.flight_id);
    const ids = [f.id, ...otherLegs(db, f)];
    const del = db.prepare('DELETE FROM flight_travellers WHERE flight_id = ? AND traveller_id = ?');
    db.transaction(() => { for (const id of ids) del.run(id, m.traveller_id); })();
  } else {
    db.prepare('DELETE FROM flight_travellers WHERE id = ?').run(membershipId);
  }
  return { success: true };
}

/** Child under 12, infant under 2, otherwise adult - used only until someone sets the passenger type by hand. */
function typeFromDob(dob, onDate) {
  if (!dob) return 'Adult';
  const b = new Date(`${String(dob).slice(0, 10)}T00:00:00Z`);
  const ref = new Date(`${String(onDate || new Date().toISOString()).slice(0, 10)}T00:00:00Z`);
  if (Number.isNaN(b.getTime()) || Number.isNaN(ref.getTime())) return 'Adult';
  let age = ref.getUTCFullYear() - b.getUTCFullYear();
  if (ref.getUTCMonth() < b.getUTCMonth() || (ref.getUTCMonth() === b.getUTCMonth() && ref.getUTCDate() < b.getUTCDate())) age -= 1;
  return age < 2 ? 'Infant' : age < 12 ? 'Child' : 'Adult';
}

/**
 * Everyone who could be on this flight (the booking's lead customer + its travellers), each flagged on / off the flight,
 * with their own ticket, seat, baggage, meal, passenger type and e-ticket. The lead is on a booking's flight unless taken off.
 */
function listMembers(flightId) {
  const db = getDb();
  const f = db.prepare('SELECT * FROM flights WHERE id = ?').get(flightId);
  if (!f) throw new Error('Flight not found.');
  const saved = db.prepare(
    `SELECT ft.*, t.full_name, t.relationship, t.gender, t.nationality, t.passport_number, t.passport_expiry_date, t.date_of_birth FROM flight_travellers ft
     JOIN travellers t ON t.id = ft.traveller_id WHERE ft.flight_id = ? ORDER BY ft.id`
  ).all(flightId);
  const detail = (row, dob) => ({
    ticket_number: (row && row.ticket_number) || '', seat: (row && row.seat) || '', baggage: (row && row.baggage) || '',
    meal: (row && row.meal) || '', e_ticket: (row && row.e_ticket) || '',
    passenger_type: (row && row.passenger_type) || typeFromDob(dob, f.departure_date)
  });
  const personFields = (p) => ({ gender: p.gender || '', nationality: p.nationality || '', passport_number: p.passport_number || '', passport_expiry_date: p.passport_expiry_date || '' });
  const members = [];
  if (f.booking_id) {
    const { lead, travellers } = bookingPeople(db, f.booking_id);
    const leadRow = db.prepare('SELECT * FROM flight_lead_passengers WHERE flight_id = ?').get(flightId);
    if (lead) {
      members.push({
        key: 'lead', is_lead: 1, traveller_id: null, membership_id: null, name: lead.full_name, relationship: 'Lead (booking holder)',
        ...personFields(lead), on_flight: leadRow ? !!leadRow.on_flight : true, ...detail(leadRow, lead.date_of_birth)
      });
    }
    for (const t of travellers) {
      const row = saved.find((s) => s.traveller_id === t.id);
      members.push({
        key: `t${t.id}`, is_lead: 0, traveller_id: t.id, membership_id: row ? row.id : null, name: t.full_name, relationship: t.relationship || 'Traveller',
        ...personFields(t), on_flight: !!row, ...detail(row, t.date_of_birth)
      });
    }
    for (const row of saved) { // someone still on the flight who is no longer on the booking - never hide them
      if (members.some((m) => m.traveller_id === row.traveller_id)) continue;
      members.push({
        key: `t${row.traveller_id}`, is_lead: 0, traveller_id: row.traveller_id, membership_id: row.id, name: row.full_name, relationship: row.relationship || 'Traveller',
        ...personFields(row), on_flight: true, off_booking: true, ...detail(row, row.date_of_birth)
      });
    }
  } else {
    for (const row of saved) {
      members.push({
        key: `t${row.traveller_id}`, is_lead: 0, traveller_id: row.traveller_id, membership_id: row.id, name: row.full_name, relationship: row.relationship || 'Traveller',
        ...personFields(row), on_flight: true, ...detail(row, row.date_of_birth)
      });
    }
  }
  return { flight_id: flightId, linked: !!f.booking_id, trip_group_id: f.trip_group_id || null, members };
}

/**
 * Save the passenger table of ONE flight (a leg): who is on it and each person's own details.
 * members = [{ is_lead, traveller_id, on_flight, ticket_number, seat, baggage, meal, passenger_type, e_ticket }]
 */
function saveMembers(flightId, members) {
  const db = getDb();
  const f = requireFlight(db, flightId);
  const list = Array.isArray(members) ? members : [];
  const onBooking = f.booking_id ? new Set(db.prepare('SELECT traveller_id FROM booking_travellers WHERE booking_id = ?').all(f.booking_id).map((r) => r.traveller_id)) : null;
  const clean = (v) => { const t = v == null ? '' : String(v).trim(); return t || null; };
  const seats = new Map(); const tickets = new Map();
  for (const m of list) {
    if (!m.on_flight) continue;
    if (!isBlank(m.passenger_type) && !PASSENGER_TYPES.includes(m.passenger_type)) throw new Error('Passenger type must be Adult, Child or Infant.');
    const name = m.name || (m.is_lead ? 'the lead passenger' : `traveller #${m.traveller_id}`);
    const seat = clean(m.seat);
    if (seat) {
      const k = seat.toUpperCase();
      if (seats.has(k)) throw new Error(`Seat ${seat} is given to both ${seats.get(k)} and ${name}.`);
      seats.set(k, name);
    }
    const tk = clean(m.ticket_number);
    if (tk) {
      const k = tk.toUpperCase();
      if (tickets.has(k)) throw new Error(`Ticket number ${tk} is given to both ${tickets.get(k)} and ${name}.`);
      tickets.set(k, name);
    }
  }
  db.transaction(() => {
    for (const m of list) {
      const d = [clean(m.ticket_number), clean(m.seat), clean(m.baggage), clean(m.meal), clean(m.passenger_type), clean(m.e_ticket)];
      if (m.is_lead) {
        if (!f.booking_id) throw new Error('Link this flight to a booking first to put the lead customer on it.');
        db.prepare(
          `INSERT INTO flight_lead_passengers (flight_id, on_flight, ticket_number, seat, baggage, meal, passenger_type, e_ticket) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(flight_id) DO UPDATE SET on_flight = excluded.on_flight, ticket_number = excluded.ticket_number, seat = excluded.seat,
             baggage = excluded.baggage, meal = excluded.meal, passenger_type = excluded.passenger_type, e_ticket = excluded.e_ticket`
        ).run(flightId, m.on_flight ? 1 : 0, ...d);
        continue;
      }
      if (!m.traveller_id) continue;
      if (!m.on_flight) { db.prepare('DELETE FROM flight_travellers WHERE flight_id = ? AND traveller_id = ?').run(flightId, m.traveller_id); continue; }
      if (onBooking && !onBooking.has(m.traveller_id)) throw new Error('Add this person to the booking (Travellers) first.');
      db.prepare(
        `INSERT INTO flight_travellers (flight_id, traveller_id, ticket_number, seat, baggage, meal, passenger_type, e_ticket) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(flight_id, traveller_id) DO UPDATE SET ticket_number = excluded.ticket_number, seat = excluded.seat, baggage = excluded.baggage,
           meal = excluded.meal, passenger_type = excluded.passenger_type, e_ticket = excluded.e_ticket`
      ).run(flightId, m.traveller_id, ...d);
    }
  })();
  return { success: true };
}

module.exports = {
  ...crud,
  create,
  update,
  remove,
  list,
  listTrips,
  stats,
  getDetail,
  listByBooking,
  createTrip,
  updateTrip,
  removeTrip,
  passengers: { list: listPassengers, add: addPassenger, remove: removePassenger },
  travellers: { list: listTravellers, add: addTraveller, addAll: addAllFromBooking, remove: removeTraveller },
  members: { list: listMembers, save: saveMembers },
  STATUSES, TRIP_TYPES, LEG_TYPES, CLASSES, STOPS, PASSENGER_TYPES
};
