const { getDb } = require('../../src/database/db');
const money = require('./money');

/**
 * Hotel master with seasonal rate cards and a quote calculator.
 * A rate is per night for one room type + meal plan between two dates (both inclusive). Rates for the same hotel, room type
 * and meal plan may not overlap, so every night has at most one price. A quote adds up the nights from check-in up to (not
 * including) check-out, season by season; a night with no rate is reported instead of being guessed.
 */
const MEAL_PLANS = ['RO', 'BB', 'HB', 'FB'];
const isDate = (d) => /^\d{4}-\d{2}-\d{2}$/.test(String(d || ''));
const clean = (v) => (v === undefined || v === null || String(v).trim() === '' ? null : String(v).trim());

function hotel(db, id) {
  const h = db.prepare('SELECT * FROM hotel_master WHERE id = ?').get(id);
  if (!h) throw new Error('Hotel not found.');
  return h;
}

function checkHotel(p) {
  const name = clean(p.name);
  if (!name) throw new Error('Hotel name is required.');
  const stars = p.star_rating === undefined || p.star_rating === null || p.star_rating === '' ? null : Number(p.star_rating);
  if (stars !== null && (!Number.isInteger(stars) || stars < 1 || stars > 5)) throw new Error('Star rating must be a whole number from 1 to 5.');
  return { name, stars };
}
function createHotel(p) {
  const { name, stars } = checkHotel(p);
  const db = getDb();
  if (db.prepare("SELECT 1 FROM hotel_master WHERE LOWER(name) = LOWER(?) AND LOWER(COALESCE(city, '')) = LOWER(?)").get(name, clean(p.city) || '')) throw new Error(`${name}${p.city ? ' (' + p.city + ')' : ''} is already in the hotel list.`);
  return { id: db.prepare('INSERT INTO hotel_master (name, city, country, star_rating, phone, email, address, notes) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run(name, clean(p.city), clean(p.country), stars, clean(p.phone), clean(p.email), clean(p.address), clean(p.notes)).lastInsertRowid };
}
function updateHotel(id, p) {
  const db = getDb();
  const cur = hotel(db, id);
  const m = { ...cur, ...p };
  const { name, stars } = checkHotel(m);
  const dup = db.prepare("SELECT id FROM hotel_master WHERE LOWER(name) = LOWER(?) AND LOWER(COALESCE(city, '')) = LOWER(?) AND id <> ?").get(name, clean(m.city) || '', id);
  if (dup) throw new Error('Another hotel with this name and city already exists.');
  db.prepare('UPDATE hotel_master SET name = ?, city = ?, country = ?, star_rating = ?, phone = ?, email = ?, address = ?, notes = ?, is_active = ? WHERE id = ?')
    .run(name, clean(m.city), clean(m.country), stars, clean(m.phone), clean(m.email), clean(m.address), clean(m.notes), m.is_active ? 1 : 0, id);
  return { success: true };
}
function listHotels({ search = '', includeInactive = false } = {}) {
  const db = getDb();
  const q = `%${String(search || '').trim()}%`;
  return db.prepare(
    `SELECT h.*, (SELECT COUNT(*) FROM hotel_rates r WHERE r.hotel_id = h.id) AS rate_count FROM hotel_master h
      WHERE (@all = 1 OR h.is_active = 1) AND (h.name LIKE @q OR COALESCE(h.city, '') LIKE @q) ORDER BY h.name COLLATE NOCASE`
  ).all({ all: includeInactive ? 1 : 0, q });
}
function removeHotel(id) {
  const db = getDb();
  const h = hotel(db, id);
  const used = db.prepare('SELECT COUNT(*) AS c FROM hotels WHERE hotel_master_id = ?').get(id).c;
  if (used) throw new Error(`${h.name} is used on ${used} booking hotel row(s), so it cannot be deleted. Mark it Inactive instead.`);
  db.prepare('DELETE FROM hotel_master WHERE id = ?').run(id); // its rate card goes with it
  return { success: true };
}

function listRates(hotelId) {
  const db = getDb(); hotel(db, hotelId);
  return db.prepare('SELECT * FROM hotel_rates WHERE hotel_id = ? ORDER BY room_type, meal_plan, valid_from').all(hotelId);
}
function checkRate(db, hotelId, p, ignoreId = null) {
  if (!isDate(p.valid_from) || !isDate(p.valid_to)) throw new Error('Dates must look like YYYY-MM-DD.');
  if (p.valid_to < p.valid_from) throw new Error('The rate ends before it starts.');
  const room = clean(p.room_type);
  if (!room) throw new Error('Room type is required.');
  const meal = clean(p.meal_plan) || 'RO';
  if (!MEAL_PLANS.includes(meal)) throw new Error(`Meal plan must be one of: ${MEAL_PLANS.join(', ')}.`);
  const rate = money.round2(p.rate_per_night);
  if (!(Number(p.rate_per_night) >= 0)) throw new Error('The rate cannot be negative.');
  const clash = db.prepare(
    `SELECT season_name, valid_from, valid_to FROM hotel_rates WHERE hotel_id = ? AND LOWER(room_type) = LOWER(?) AND meal_plan = ? AND id <> ? AND valid_from <= ? AND valid_to >= ?`
  ).get(hotelId, room, meal, ignoreId || 0, p.valid_to, p.valid_from);
  if (clash) throw new Error(`These dates overlap the ${clash.season_name || 'existing'} rate (${clash.valid_from} to ${clash.valid_to}) for the same room type and meal plan.`);
  return { room, meal, rate, currency: require('./currencyService').getCurrency(db) };
}
function addRate(hotelId, p) {
  const db = getDb(); hotel(db, hotelId);
  const c = checkRate(db, hotelId, p);
  return { id: db.prepare('INSERT INTO hotel_rates (hotel_id, season_name, valid_from, valid_to, room_type, meal_plan, rate_per_night, currency) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run(hotelId, clean(p.season_name), p.valid_from, p.valid_to, c.room, c.meal, c.rate, c.currency).lastInsertRowid };
}
function updateRate(id, p) {
  const db = getDb();
  const cur = db.prepare('SELECT * FROM hotel_rates WHERE id = ?').get(id);
  if (!cur) throw new Error('Rate not found.');
  const m = { ...cur, ...p };
  const c = checkRate(db, cur.hotel_id, m, id);
  db.prepare('UPDATE hotel_rates SET season_name = ?, valid_from = ?, valid_to = ?, room_type = ?, meal_plan = ?, rate_per_night = ?, currency = ? WHERE id = ?')
    .run(clean(m.season_name), m.valid_from, m.valid_to, c.room, c.meal, c.rate, c.currency, id);
  return { success: true };
}
function removeRate(id) {
  if (!getDb().prepare('DELETE FROM hotel_rates WHERE id = ?').run(id).changes) throw new Error('Rate not found.');
  return { success: true };
}

/** Total for `rooms` rooms from checkIn up to (not including) checkOut. */
function quote({ hotel_id, room_type, meal_plan = 'RO', check_in, check_out, rooms = 1 }) {
  const db = getDb();
  const h = hotel(db, hotel_id);
  if (!isDate(check_in) || !isDate(check_out)) throw new Error('Check-in and check-out must be dates (YYYY-MM-DD).');
  if (check_out <= check_in) throw new Error('Check-out must be after check-in.');
  const n = Number(rooms);
  if (!Number.isInteger(n) || n < 1 || n > 500) throw new Error('Number of rooms must be a whole number of at least 1.');
  const nights = db.prepare("WITH RECURSIVE d(day) AS (SELECT ? UNION ALL SELECT date(day, '+1 day') FROM d WHERE date(day, '+1 day') < ?) SELECT day FROM d").all(check_in, check_out).map((r) => r.day);
  if (nights.length > 366) throw new Error('A quote can cover at most 366 nights.');
  const rates = db.prepare('SELECT * FROM hotel_rates WHERE hotel_id = ? AND LOWER(room_type) = LOWER(?) AND meal_plan = ? ORDER BY valid_from').all(hotel_id, String(room_type || ''), meal_plan);
  const missing = []; const groups = new Map();
  for (const day of nights) {
    const r = rates.find((x) => x.valid_from <= day && x.valid_to >= day);
    if (!r) { missing.push(day); continue; }
    const g = groups.get(r.id) || { season: r.season_name || `${r.valid_from} to ${r.valid_to}`, rate_per_night: r.rate_per_night, currency: r.currency, nights: 0 };
    g.nights += 1; groups.set(r.id, g);
  }
  if (missing.length) throw new Error(`No ${room_type} / ${meal_plan} rate for ${missing.length} night(s), starting ${missing[0]}. Add or extend a rate first.`);
  const lines = [...groups.values()].map((g) => ({ ...g, amount: money.round2(g.rate_per_night * g.nights * n) }));
  const total = money.round2(lines.reduce((a, l) => a + l.amount, 0));
  return { hotel: h.name, hotel_master_id: h.id, city: h.city, country: h.country, room_type, meal_plan, rooms: n, nights: nights.length,
    currency: require('./currencyService').getCurrency(db), lines, total };
}

// ---------------------------------------------------------------- allotments
/**
 * Allotment = rooms the agency has contracted with a hotel for a room type and period. Usage is counted from booking hotel rows that
 * are linked to the hotel in the master, have the same room type and are not Cancelled, night by night (a row uses its rooms on
 * every night from check-in up to, not including, check-out). Going over an allotment is a WARNING, never a block.
 */
function listAllotments(hotelId) {
  const db = getDb(); hotel(db, hotelId);
  return db.prepare('SELECT * FROM hotel_allotments WHERE hotel_id = ? ORDER BY room_type, date_from').all(hotelId);
}
function checkAllotment(db, hotelId, p, ignoreId = null) {
  if (!isDate(p.date_from) || !isDate(p.date_to)) throw new Error('Dates must look like YYYY-MM-DD.');
  if (p.date_to < p.date_from) throw new Error('The allotment ends before it starts.');
  const room = clean(p.room_type);
  if (!room) throw new Error('Room type is required.');
  const rooms = Number(p.rooms);
  if (!Number.isInteger(rooms) || rooms < 1) throw new Error('Rooms must be a whole number of at least 1.');
  const clash = db.prepare('SELECT date_from, date_to FROM hotel_allotments WHERE hotel_id = ? AND LOWER(room_type) = LOWER(?) AND id <> ? AND date_from <= ? AND date_to >= ?')
    .get(hotelId, room, ignoreId || 0, p.date_to, p.date_from);
  if (clash) throw new Error(`These dates overlap an existing ${room} allotment (${clash.date_from} to ${clash.date_to}). Edit that one instead.`);
  return { room, rooms };
}
function addAllotment(hotelId, p) {
  const db = getDb(); hotel(db, hotelId);
  const c = checkAllotment(db, hotelId, p);
  return { id: db.prepare('INSERT INTO hotel_allotments (hotel_id, room_type, date_from, date_to, rooms, notes) VALUES (?, ?, ?, ?, ?, ?)').run(hotelId, c.room, p.date_from, p.date_to, c.rooms, clean(p.notes)).lastInsertRowid };
}
function updateAllotment(id, p) {
  const db = getDb();
  const cur = db.prepare('SELECT * FROM hotel_allotments WHERE id = ?').get(id);
  if (!cur) throw new Error('Allotment not found.');
  const m = { ...cur, ...p };
  const c = checkAllotment(db, cur.hotel_id, m, id);
  db.prepare('UPDATE hotel_allotments SET room_type = ?, date_from = ?, date_to = ?, rooms = ?, notes = ? WHERE id = ?').run(c.room, m.date_from, m.date_to, c.rooms, clean(m.notes), id);
  return { success: true };
}
function removeAllotment(id) {
  if (!getDb().prepare('DELETE FROM hotel_allotments WHERE id = ?').run(id).changes) throw new Error('Allotment not found.');
  return { success: true };
}

const nightsList = (db, from, toExclusive) => db.prepare("WITH RECURSIVE d(day) AS (SELECT ? UNION ALL SELECT date(day, '+1 day') FROM d WHERE date(day, '+1 day') < ?) SELECT day FROM d").all(from, toExclusive).map((r) => r.day);

/** Night by night: contracted rooms, rooms used by linked bookings, and what is free (negative = over the allotment). Nights without an allotment have contracted = null. */
function availability({ hotel_id, room_type, from, to }) {
  const db = getDb(); hotel(db, hotel_id);
  if (!isDate(from) || !isDate(to)) throw new Error('From and to must be dates (YYYY-MM-DD).');
  if (to <= from) throw new Error('The end date must be after the start date.');
  const nights = nightsList(db, from, to);
  if (nights.length > 366) throw new Error('At most 366 nights can be checked at once.');
  const allot = db.prepare('SELECT * FROM hotel_allotments WHERE hotel_id = ? AND LOWER(room_type) = LOWER(?)').all(hotel_id, String(room_type || ''));
  const rows = db.prepare("SELECT check_in, check_out, COALESCE(number_of_rooms, 1) AS rooms FROM hotels WHERE hotel_master_id = ? AND LOWER(COALESCE(room_type, '')) = LOWER(?) AND status != 'Cancelled' AND check_in IS NOT NULL AND check_out IS NOT NULL").all(hotel_id, String(room_type || ''));
  const out = nights.map((day) => {
    const a = allot.find((x) => x.date_from <= day && x.date_to >= day);
    const used = rows.filter((r) => String(r.check_in).slice(0, 10) <= day && String(r.check_out).slice(0, 10) > day).reduce((s, r) => s + Number(r.rooms), 0);
    return { date: day, contracted: a ? a.rooms : null, used, free: a ? a.rooms - used : null };
  });
  const constrained = out.filter((n) => n.contracted !== null);
  return { hotel_id, room_type, nights: out, min_free: constrained.length ? Math.min(...constrained.map((n) => n.free)) : null, over_allotment: constrained.some((n) => n.free < 0) };
}

/** Warnings for one booking hotel row (used right after it is saved): nights where its room type is over the allotment. */
function warningsForRow(hotelRowId) {
  const db = getDb();
  const r = db.prepare("SELECT hotel_name, hotel_master_id, room_type, check_in, check_out, status FROM hotels WHERE id = ?").get(hotelRowId);
  if (!r || !r.hotel_master_id || !r.room_type || !r.check_in || !r.check_out || r.status === 'Cancelled' || String(r.check_out).slice(0, 10) <= String(r.check_in).slice(0, 10)) return [];
  const a = availability({ hotel_id: r.hotel_master_id, room_type: r.room_type, from: String(r.check_in).slice(0, 10), to: String(r.check_out).slice(0, 10) });
  const over = a.nights.filter((n) => n.contracted !== null && n.free < 0);
  if (!over.length) return [];
  const worst = Math.min(...over.map((n) => n.free));
  return [`${r.hotel_name} ${r.room_type}: over the contracted allotment on ${over.length} night(s), starting ${over[0].date} (by up to ${Math.abs(worst)} room${Math.abs(worst) === 1 ? '' : 's'}).`];
}

module.exports = { listAllotments, addAllotment, updateAllotment, removeAllotment, availability, warningsForRow, MEAL_PLANS, createHotel, updateHotel, listHotels, removeHotel, listRates, addRate, updateRate, removeRate, quote };
