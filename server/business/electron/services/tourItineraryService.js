const { getDb } = require('../../src/database/db');

/** Day-by-day itinerary of a tour. Day numbers are unique per tour; days can be added, edited, removed and copied from another tour. */
function tour(db, id) {
  const t = db.prepare('SELECT id, tour_name FROM tours WHERE id = ?').get(id);
  if (!t) throw new Error('Tour not found.');
  return t;
}
function check(p) {
  const day = Number(p.day_no);
  if (!Number.isInteger(day) || day < 1 || day > 60) throw new Error('Day number must be a whole number from 1 to 60.');
  if (!p.title || !String(p.title).trim()) throw new Error('Each day needs a title.');
  return day;
}
const clean = (v) => (v === undefined || v === null || String(v).trim() === '' ? null : String(v).trim());

function list(tourId) {
  const db = getDb();
  tour(db, tourId);
  return db.prepare('SELECT * FROM tour_days WHERE tour_id = ? ORDER BY day_no').all(tourId);
}
function add(tourId, p) {
  const db = getDb();
  tour(db, tourId);
  const day = check(p);
  if (db.prepare('SELECT 1 FROM tour_days WHERE tour_id = ? AND day_no = ?').get(tourId, day)) throw new Error(`Day ${day} already exists for this tour.`);
  return { id: db.prepare('INSERT INTO tour_days (tour_id, day_no, title, city, description, hotel, meals) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(tourId, day, String(p.title).trim(), clean(p.city), clean(p.description), clean(p.hotel), clean(p.meals)).lastInsertRowid };
}
function update(id, p) {
  const db = getDb();
  const cur = db.prepare('SELECT * FROM tour_days WHERE id = ?').get(id);
  if (!cur) throw new Error('Itinerary day not found.');
  const m = { ...cur, ...p };
  const day = check(m);
  if (day !== cur.day_no && db.prepare('SELECT 1 FROM tour_days WHERE tour_id = ? AND day_no = ?').get(cur.tour_id, day)) throw new Error(`Day ${day} already exists for this tour.`);
  db.prepare('UPDATE tour_days SET day_no = ?, title = ?, city = ?, description = ?, hotel = ?, meals = ? WHERE id = ?')
    .run(day, String(m.title).trim(), clean(m.city), clean(m.description), clean(m.hotel), clean(m.meals), id);
  return { success: true };
}
function remove(id) {
  if (!getDb().prepare('DELETE FROM tour_days WHERE id = ?').run(id).changes) throw new Error('Itinerary day not found.');
  return { success: true };
}
/** Copies every day of another tour (only into a tour that has no days yet, so nothing is overwritten). */
function copyFrom(tourId, sourceTourId) {
  const db = getDb();
  tour(db, tourId); tour(db, sourceTourId);
  if (Number(tourId) === Number(sourceTourId)) throw new Error('Choose a different tour to copy from.');
  if (db.prepare('SELECT COUNT(*) AS c FROM tour_days WHERE tour_id = ?').get(tourId).c) throw new Error('This tour already has an itinerary. Remove its days first.');
  const src = db.prepare('SELECT * FROM tour_days WHERE tour_id = ? ORDER BY day_no').all(sourceTourId);
  if (!src.length) throw new Error('The other tour has no itinerary to copy.');
  const ins = db.prepare('INSERT INTO tour_days (tour_id, day_no, title, city, description, hotel, meals) VALUES (?, ?, ?, ?, ?, ?, ?)');
  db.transaction(() => { for (const d of src) ins.run(tourId, d.day_no, d.title, d.city, d.description, d.hotel, d.meals); })();
  return { copied: src.length };
}

module.exports = { list, add, update, remove, copyFrom };
