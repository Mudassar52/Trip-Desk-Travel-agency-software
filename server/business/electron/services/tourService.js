const { getDb } = require('../../src/database/db');
const { makeCrudService } = require('./genericCrud');
const groupLink = require('./groupBookingLink');

const TOUR_FIELDS = [
  'tour_name','region','travel_style','journey','depart_from','route_cities','leader_name','departure_mode','travel_stage', 'destination', 'country', 'city', 'start_date', 'end_date', 'duration',
  'total_seats', 'available_seats', 'package_price', 'hotel', 'transport', 'meals',
  'activities', 'guide', 'description', 'notes'
];

function validateTour(payload) {
  if (!payload.tour_name || !payload.tour_name.trim()) {
    throw new Error('Tour name is required.');
  }
  if (payload.start_date && payload.end_date && new Date(payload.end_date) < new Date(payload.start_date)) {
    throw new Error('End date cannot be before the start date.');
  }
}

// The form sends '' for an empty number box. Stored as text, '' later behaves like 0 in comparisons (a tour with NO seat
// limit looked "full"), so blanks become real numbers here. Only keys the caller sent are touched (partial updates are fine).
function cleanNumbers(payload) {
  for (const f of ['total_seats', 'available_seats']) {
    if (!Object.prototype.hasOwnProperty.call(payload, f)) continue;
    if (payload[f] === '' || payload[f] === null || payload[f] === undefined) { payload[f] = f === 'total_seats' ? 0 : null; continue; }
    const n = Number(payload[f]);
    if (!Number.isInteger(n) || n < 0) throw new Error(`${f === 'total_seats' ? 'Total seats' : 'Available seats'} must be a whole number, 0 or more.`);
    payload[f] = n;
  }
  if (Object.prototype.hasOwnProperty.call(payload, 'package_price')) {
    if (payload.package_price === '' || payload.package_price === null || payload.package_price === undefined) payload.package_price = 0;
    const n = Number(payload.package_price);
    if (!Number.isFinite(n) || n < 0) throw new Error('Package price must be a number, 0 or more.');
    payload.package_price = n;
  }
}

function validateTourFull(payload) {
  validateTour(payload);
  cleanNumbers(payload);
}

const crud = makeCrudService('tours', TOUR_FIELDS, {
  validate: validateTourFull,
  recordLabelField: 'tour_name'
});

// Wrap create so available_seats defaults sensibly when not provided.
function create(payload) {
  const p = { ...payload };
  cleanNumbers(p);
  if (p.available_seats === undefined || p.available_seats === null) {
    p.available_seats = p.total_seats || 0;
  }
  return crud.create(p);
}

// Changing the seat limit must re-count what is left (it used to keep the old "available" until the next booking touched it).
function update(id, payload) {
  const p = { ...payload };
  return getDb().transaction(()=>{
  getDb().prepare('SELECT id FROM tours WHERE id=? FOR UPDATE').get(id);
  groupLink.checkCapacity(getDb(),'Tour',id,p.total_seats);
  const result = crud.update(id, p);
  if (Object.prototype.hasOwnProperty.call(p, 'total_seats')) {
    const db = getDb();
    const taken = db.prepare('SELECT COALESCE(SUM(seats), 0) AS s FROM tour_passengers WHERE tour_id = ?').get(id).s;
    const total = Number(p.total_seats) || 0;
    db.prepare('UPDATE tours SET available_seats = ? WHERE id = ?').run(total > 0 ? Math.max(total - taken, 0) : 0, id);
  }
  return result;
  })();
}

function listPassengers(tourId) {
  const db = getDb();
  return db
    .prepare(
      `SELECT tp.id AS membership_id, tp.notes, c.id AS customer_id, c.full_name, c.phone, c.passport_number,
              tp.seats, tp.booking_id, b.booking_code, b.status AS booking_status,
              (SELECT string_agg(t.full_name, ', ' ORDER BY t.id) FROM booking_travellers bt JOIN travellers t ON t.id = bt.traveller_id WHERE bt.booking_id = tp.booking_id AND lower(COALESCE(t.relationship, '')) <> 'self') AS family_names
       FROM tour_passengers tp
       JOIN customers c ON c.id = tp.customer_id
       LEFT JOIN bookings b ON b.id = tp.booking_id
       WHERE tp.tour_id = ?
       ORDER BY tp.id ASC`
    )
    .all(tourId);
}

function addPassenger(tourId, customerId, notes) {
  const db = getDb();
  const tour = db.prepare('SELECT total_seats, available_seats FROM tours WHERE id = ?').get(tourId);
  if (!tour) throw new Error('Tour not found.');
  const limited = Number(tour.total_seats) > 0; // total_seats 0 / blank = no seat limit set
  if (limited && Number(tour.available_seats) <= 0) {
    throw new Error('No available seats left on this tour.');
  }
  const existing = db.prepare('SELECT id FROM tour_passengers WHERE tour_id = ? AND customer_id = ?').get(tourId, customerId);
  if (existing) throw new Error('This customer is already on the tour.');

  db.prepare('INSERT INTO tour_passengers (tour_id, customer_id, notes) VALUES (?, ?, ?)').run(tourId, customerId, notes || null);
  if (limited) db.prepare('UPDATE tours SET available_seats = MAX(available_seats - 1, 0) WHERE id = ?').run(tourId);
  return { success: true };
}

function removePassenger(membershipId, tourId) {
  const db = getDb();
  // seats that come from a booking are managed on that booking (same rule as Umrah / Hajj groups)
  const row = db.prepare('SELECT tp.booking_id, b.booking_code FROM tour_passengers tp LEFT JOIN bookings b ON b.id = tp.booking_id WHERE tp.id = ?').get(membershipId);
  if (row && row.booking_id) throw new Error(`This seat comes from booking ${row.booking_code}. Change or cancel that booking's tour instead of removing it here.`);
  db.prepare('DELETE FROM tour_passengers WHERE id = ?').run(membershipId);
  const tour = db.prepare('SELECT total_seats FROM tours WHERE id = ?').get(tourId);
  const remaining = db.prepare('SELECT COALESCE(SUM(seats), 0) AS c FROM tour_passengers WHERE tour_id = ?').get(tourId).c;
  if ((tour?.total_seats || 0) > 0) db.prepare('UPDATE tours SET available_seats = ? WHERE id = ?').run(Math.max(tour.total_seats - remaining, 0), tourId);
  return { success: true };
}

/** A tour that bookings still point at cannot be deleted from under them (cancelled ones are history, but still linked). */
function remove(id) {
  const linked = groupLink.bookingsInGroup(getDb(), 'Tour', id);
  if (linked.length) {
    throw new Error(`${linked.length} booking(s) (${linked.slice(0, 3).map((b) => b.booking_code).join(', ')}${linked.length > 3 ? ', ...' : ''}) are linked to this tour. Move or delete them first.`);
  }
  return crud.remove(id);
}

module.exports = {
  ...crud,
  create,
  update,
  remove,
  passengers: { list: listPassengers, add: addPassenger, remove: removePassenger }
};
