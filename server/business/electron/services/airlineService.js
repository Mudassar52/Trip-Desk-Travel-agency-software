/** Airlines added by staff (name + logo). They sit beside the built-in airline list and show up in every airline field. */
const { getDb } = require('../../src/database/db');

const MAX_LOGO_CHARS = 450000; // ~330 KB of image; the screen shrinks pictures before sending, this is the safety net
const DATA_URL = /^data:image\/(png|jpeg|webp|gif);base64,[A-Za-z0-9+/=]+$/;

function list() {
  const db = getDb();
  return db.prepare('SELECT id, name, logo_data, created_at FROM custom_airlines ORDER BY name COLLATE NOCASE').all()
    .map((a) => ({ ...a, flights_using: db.prepare('SELECT COUNT(*) AS c FROM flights WHERE LOWER(airline) = LOWER(?)').get(a.name).c }));
}

function clean(payload) {
  const name = String(payload.name || '').replace(/\s+/g, ' ').trim();
  if (!name) throw new Error('Airline name is required.');
  if (name.length > 80) throw new Error('Airline name is too long (80 characters at most).');
  let logo = payload.logo === undefined ? undefined : (payload.logo || null);
  if (logo) {
    if (!DATA_URL.test(logo)) throw new Error('The logo must be a PNG, JPG, WEBP or GIF picture.');
    if (logo.length > MAX_LOGO_CHARS) throw new Error('That picture is too large. Use a smaller image (a logo about 200 pixels wide is plenty).');
  }
  return { name, logo };
}

function save(payload = {}) {
  const db = getDb();
  const { name, logo } = clean(payload);
  const clash = db.prepare('SELECT id FROM custom_airlines WHERE name = ? COLLATE NOCASE AND id <> ?').get(name, payload.id ? Number(payload.id) : 0);
  if (clash) throw new Error(`"${name}" is already in your airline list.`);
  if (payload.id) {
    const row = db.prepare('SELECT id, name FROM custom_airlines WHERE id = ?').get(Number(payload.id));
    if (!row) throw new Error('Airline not found.');
    db.transaction(() => {
      db.prepare("UPDATE custom_airlines SET name = ?, logo_data = CASE WHEN ? THEN ? ELSE logo_data END, updated_at = datetime('now') WHERE id = ?")
        .run(name, logo === undefined ? 0 : 1, logo === undefined ? null : logo, row.id);
      // flights store the airline by name: a rename follows through so older flights keep their logo
      if (row.name.toLowerCase() !== name.toLowerCase()) db.prepare('UPDATE flights SET airline = ? WHERE LOWER(airline) = LOWER(?)').run(name, row.name);
    })();
    return { id: row.id };
  }
  const info = db.prepare('INSERT INTO custom_airlines (name, logo_data) VALUES (?, ?)').run(name, logo || null);
  return { id: info.lastInsertRowid };
}

function remove(id) {
  const db = getDb();
  const row = db.prepare('SELECT id, name FROM custom_airlines WHERE id = ?').get(Number(id));
  if (!row) throw new Error('Airline not found.');
  db.prepare('DELETE FROM custom_airlines WHERE id = ?').run(row.id);
  return { success: true }; // flights already saved with this name keep it (only the logo and the picker entry go)
}

module.exports = { list, save, remove };
