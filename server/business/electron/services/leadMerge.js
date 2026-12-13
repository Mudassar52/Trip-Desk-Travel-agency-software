/**
 * The booking holder (lead customer) is ONE person with ONE record: the customer. Companions are `travellers` rows.
 *
 * Older data (and the Travellers page, which pre-fills its first card with "Self") also typed the holder in as a traveller
 * row, which made them appear twice: once as the lead and once as a traveller on the booking, on the visa page, on the
 * flight's passenger list, in hotel rooms, in vehicles and in the readiness check - while the passport and gender typed
 * on that traveller row never reached the lead shown on the booking.
 *
 * This module folds such a row into the lead:
 *   1. its identity data (gender, passport, expiry, nationality ...) is copied onto the customer (blank fields only, unless
 *      the caller says the typed values are the truth),
 *   2. whatever was attached to it (flight seat / ticket, hotel room, vehicle, visa application, documents ...) is moved
 *      onto the lead, never dropped,
 *   3. the traveller row is taken off the booking and, once nothing refers to it any more, deleted.
 *
 * Every function takes the open `db` (so it can run inside the startup migration and inside a service transaction).
 */
const { isLeadDuplicate, leadOf } = require('./bookingMembers');

const LEAD_FIELDS = ['date_of_birth', 'gender', 'nationality', 'passport_number', 'passport_issue_date', 'passport_expiry_date'];
const blank = (v) => v === null || v === undefined || String(v).trim() === '';

/** Tables whose rows point at a traveller, other than the booking membership itself. */
function tablesWithTravellerId(db) {
  const out = [];
  for (const { name } of db.prepare("SELECT table_name AS name FROM information_schema.tables WHERE table_schema='agency' AND table_type='BASE TABLE'").all()) {
    const col = db.prepare(`PRAGMA table_info(${name})`).all().find((c) => c.name === 'traveller_id');
    if (col) out.push({ table: name, notNull: !!col.notnull });
  }
  return out;
}

/** Copy the typed identity fields onto the customer. overwrite = the typed value wins over what the customer has. */
function absorbIdentity(db, customerId, person, { overwrite = false } = {}) {
  const cust = db.prepare('SELECT * FROM customers WHERE id = ?').get(customerId);
  if (!cust) return [];
  const sets = []; const params = { id: customerId }; const changed = [];
  for (const f of LEAD_FIELDS) {
    if (person[f] === undefined) continue;
    const v = blank(person[f]) ? null : person[f];
    if (v === null && !overwrite) continue;                // never blank a customer field by merging
    if (!overwrite && !blank(cust[f])) continue;           // fill blanks only
    if (String(cust[f] ?? '') === String(v ?? '')) continue;
    sets.push(`${f} = @${f}`); params[f] = v; changed.push(f);
  }
  if (sets.length) {
    sets.push("updated_at = datetime('now')");
    db.prepare(`UPDATE customers SET ${sets.join(', ')} WHERE id = @id`).run(params);
  }
  return changed;
}

function moveFlights(db, bookingId, travellerId) {
  const cols = ['ticket_number', 'seat', 'baggage', 'meal', 'passenger_type', 'e_ticket'];
  for (const ft of db.prepare('SELECT ft.* FROM flight_travellers ft JOIN flights f ON f.id = ft.flight_id WHERE f.booking_id = ? AND ft.traveller_id = ?').all(bookingId, travellerId)) {
    const lead = db.prepare('SELECT * FROM flight_lead_passengers WHERE flight_id = ?').get(ft.flight_id);
    if (!lead) {
      db.prepare(`INSERT INTO flight_lead_passengers (flight_id, on_flight, ${cols.join(', ')}) VALUES (?, 1, ?, ?, ?, ?, ?, ?)`)
        .run(ft.flight_id, ...cols.map((c) => ft[c] ?? null));
    } else {
      const sets = ['on_flight = 1']; const params = [];
      for (const c of cols) if (blank(lead[c]) && !blank(ft[c])) { sets.push(`${c} = ?`); params.push(ft[c]); }
      db.prepare(`UPDATE flight_lead_passengers SET ${sets.join(', ')} WHERE flight_id = ?`).run(...params, ft.flight_id);
    }
    db.prepare('DELETE FROM flight_travellers WHERE id = ?').run(ft.id);
  }
}

/** hotel_guests / transportation_travellers / other_service_travellers: the person becomes the lead row of that service. */
function moveServiceMembers(db, { table, fk, ownerTable }, bookingId, travellerId) {
  const hasRoom = db.prepare(`PRAGMA table_info(${table})`).all().some((c) => c.name === 'room_number');
  for (const g of db.prepare(`SELECT x.* FROM ${table} x JOIN ${ownerTable} o ON o.id = x.${fk} WHERE o.booking_id = ? AND x.traveller_id = ?`).all(bookingId, travellerId)) {
    const lead = db.prepare(`SELECT * FROM ${table} WHERE ${fk} = ? AND is_lead = 1`).get(g[fk]);
    if (lead) {
      if (hasRoom && blank(lead.room_number) && !blank(g.room_number)) db.prepare(`UPDATE ${table} SET room_number = ? WHERE id = ?`).run(g.room_number, lead.id);
      db.prepare(`DELETE FROM ${table} WHERE id = ?`).run(g.id);
    } else {
      db.prepare(`UPDATE ${table} SET traveller_id = NULL, is_lead = 1 WHERE id = ?`).run(g.id);
    }
  }
}

/** The lead and the traveller row each have a visa application for the same country on this booking: keep ONE. */
function moveVisas(db, bookingId, customerId, travellerId, notes) {
  const touched = [];
  for (const v of db.prepare('SELECT * FROM visa_applications WHERE booking_id = ? AND traveller_id = ?').all(bookingId, travellerId)) {
    const same = db.prepare(
      `SELECT * FROM visa_applications WHERE booking_id = ? AND customer_id = ? AND traveller_id IS NULL AND lower(trim(COALESCE(country, ''))) = lower(trim(COALESCE(?, ''))) ORDER BY id`
    ).get(bookingId, v.customer_id, v.country);
    const hasDocs = (id) => { try { return db.prepare('SELECT 1 FROM documents WHERE visa_id = ? LIMIT 1').get(id); } catch (_) { return true; } };
    const empty = (r) => (r.status || 'Documents Pending') === 'Documents Pending' && blank(r.application_number) && blank(r.visa_number) && !hasDocs(r.id);
    if (!same) {
      db.prepare('UPDATE visa_applications SET traveller_id = NULL WHERE id = ?').run(v.id);
    } else if (empty(v)) {
      db.prepare('DELETE FROM visa_applications WHERE id = ?').run(v.id);          // the typed-again copy has nothing the lead's does not
    } else if (empty(same)) {
      db.prepare('DELETE FROM visa_applications WHERE id = ?').run(same.id);      // the lead's was only the blank placeholder: the real one takes over
      db.prepare('UPDATE visa_applications SET traveller_id = NULL WHERE id = ?').run(v.id);
    } else {
      db.prepare('UPDATE visa_applications SET traveller_id = NULL WHERE id = ?').run(v.id);   // both hold real work: keep both, flagged
      notes.push(`Booking #${bookingId}: the lead has two ${v.country || ''} visa applications that both hold data - please keep one.`);
    }
    touched.push({ customer_id: v.customer_id, booking_id: bookingId });
  }
  return touched;
}

/**
 * Fold one traveller row that is the booking holder typed in again into the lead of ONE booking.
 * Returns { changed: [customer fields filled] }.
 */
function foldIntoLead(db, bookingId, travellerId, { overwrite = false, notes = [] } = {}) {
  const b = db.prepare('SELECT id, customer_id FROM bookings WHERE id = ?').get(bookingId);
  const t = db.prepare('SELECT * FROM travellers WHERE id = ?').get(travellerId);
  if (!b || !t) return { changed: [] };
  const changed = absorbIdentity(db, b.customer_id, t, { overwrite });
  moveFlights(db, bookingId, travellerId);
  moveServiceMembers(db, { table: 'hotel_guests', fk: 'hotel_id', ownerTable: 'hotels' }, bookingId, travellerId);
  moveServiceMembers(db, { table: 'transportation_travellers', fk: 'transportation_id', ownerTable: 'transportation' }, bookingId, travellerId);
  moveServiceMembers(db, { table: 'other_service_travellers', fk: 'other_service_id', ownerTable: 'other_services' }, bookingId, travellerId);
  db.prepare('UPDATE other_services SET traveller_id = NULL WHERE booking_id = ? AND traveller_id = ?').run(bookingId, travellerId);
  const visas = moveVisas(db, bookingId, b.customer_id, travellerId, notes);
  db.prepare('DELETE FROM booking_travellers WHERE booking_id = ? AND traveller_id = ?').run(bookingId, travellerId);
  return { changed, visas };
}

/**
 * After a traveller row has been folded away from every booking: if it is the customer's own "Self" record and nothing
 * else refers to it, point the leftovers (documents, rooms, tickets, deadlines ... of "the customer themselves") at the
 * customer and delete the row. Anything that cannot be moved safely leaves the row in place (it stays hidden from the
 * booking lists), so nothing is ever lost.
 */
function retireIfUnused(db, travellerId) {
  const t = db.prepare('SELECT * FROM travellers WHERE id = ?').get(travellerId);
  if (!t || !t.customer_id) return false;
  if (db.prepare('SELECT 1 FROM booking_travellers WHERE traveller_id = ? LIMIT 1').get(travellerId)) return false;
  const owner = db.prepare('SELECT id, full_name, passport_number FROM customers WHERE id = ?').get(t.customer_id);
  if (!isLeadDuplicate(owner, t)) return false;
  const tables = tablesWithTravellerId(db).filter((x) => x.table !== 'booking_travellers');
  for (const { table, notNull } of tables) {
    const n = db.prepare(`SELECT COUNT(*) AS c FROM ${table} WHERE traveller_id = ?`).get(travellerId).c;
    if (!n) continue;
    if (!notNull) { db.prepare(`UPDATE ${table} SET traveller_id = NULL WHERE traveller_id = ?`).run(travellerId); continue; }
    if (['flight_travellers', 'quotation_travellers'].includes(table)) { db.prepare(`DELETE FROM ${table} WHERE traveller_id = ?`).run(travellerId); continue; }
    return false;   // an unknown table needs this row: leave it alone
  }
  db.prepare('DELETE FROM travellers WHERE id = ?').run(travellerId);
  return true;
}

/** Remember that this customer is listed on the Travellers page (their own card lives on the customer record). */
function markListed(db, customerId) {
  db.prepare('INSERT OR IGNORE INTO traveller_lead_listing (customer_id) VALUES (?)').run(customerId);
}

/**
 * Startup / repair: every booking whose traveller list still contains the holder typed in again is cleaned.
 * Idempotent: a clean database changes nothing. Returns a summary.
 */
function mergeLeadDuplicates(db) {
  const summary = { folded: 0, retired: 0, filled: 0, notes: [] };
  const links = db.prepare('SELECT bt.booking_id, bt.traveller_id FROM booking_travellers bt ORDER BY bt.id').all();
  const touchedTravellers = new Set();
  const visaRefresh = [];
  db.transaction(() => {
    for (const { booking_id, traveller_id } of links) {
      const lead = leadOf(db, booking_id);
      const t = db.prepare('SELECT * FROM travellers WHERE id = ?').get(traveller_id);
      if (!lead || !t || !isLeadDuplicate(lead, t)) continue;
      const r = foldIntoLead(db, booking_id, traveller_id, { notes: summary.notes });
      summary.folded += 1; summary.filled += r.changed.length;
      visaRefresh.push(...(r.visas || []));
      touchedTravellers.add(traveller_id);
      markListed(db, lead.id);
    }
    // "Self" rows that were never put on a booking: their details still belong on the customer record
    for (const t of db.prepare('SELECT * FROM travellers WHERE customer_id IS NOT NULL').all()) {
      const owner = db.prepare('SELECT id, full_name, passport_number FROM customers WHERE id = ?').get(t.customer_id);
      if (!owner || !isLeadDuplicate(owner, t)) continue;
      if (db.prepare('SELECT 1 FROM booking_travellers WHERE traveller_id = ? LIMIT 1').get(t.id)) continue;
      summary.filled += absorbIdentity(db, owner.id, t).length;
      markListed(db, owner.id);
      touchedTravellers.add(t.id);
    }
    for (const id of touchedTravellers) if (retireIfUnused(db, id)) summary.retired += 1;
  })();
  if (visaRefresh.length) {
    const groupLink = require('./groupLinkService');
    for (const v of visaRefresh) { try { groupLink.refreshForVisa(v); } catch (_) { /* a group that no longer exists must not stop startup */ } }
  }
  if (summary.folded || summary.retired) {
    db.prepare(`INSERT INTO audit_logs (action, record_type, record_id, description) VALUES ('Lead Duplicates Merged', 'system', 0, ?)`)
      .run(`${summary.folded} traveller row(s) that were the booking holder typed in again were merged into the lead customer.`);
  }
  return summary;
}

module.exports = { LEAD_FIELDS, absorbIdentity, foldIntoLead, retireIfUnused, markListed, mergeLeadDuplicates };
