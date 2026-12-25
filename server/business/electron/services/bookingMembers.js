/**
 * "Who is in this vehicle / on this ziyarat service?" - one list of the booking's people (the lead customer + every named
 * traveller), each ticked or not. Mirrors how hotel guests work (hotelService.guests), so the family flow behaves the same
 * on every page.
 *
 *   cfg = { table, fk, ownerTable, legacyTravellerColumn? }
 *   - table / fk: the membership table and its owner column (transportation_travellers.transportation_id, ...)
 *   - ownerTable: the table holding the booking_id (transportation / other_services)
 *   - legacyTravellerColumn: an older single-person column on the owner (other_services.traveller_id) that is kept as it was;
 *     while nothing has been saved yet it decides the default tick (just that person), otherwise everybody is ticked.
 *
 * People who have since been taken off the booking never appear (travellerService.removeFromBooking also deletes their rows).
 */

const normName = (s) => String(s || '').trim().replace(/\s+/g, ' ').toLowerCase();
const normPassport = (s) => String(s || '').replace(/[\s-]/g, '').toUpperCase();

/**
 * True when a traveller row is really the booking holder typed in again, so it would be a double entry (the lead customer
 * already carries gender / passport / expiry / nationality):
 *   - the same passport number is the same person;
 *   - two DIFFERENT passport numbers are two people, unless the row says "Self" with the holder's name (a renewed passport);
 *   - with no passport to compare, relationship "Self" or the same name is the holder.
 * (A father and son can share a name, never a passport; a "Self" row with another name AND another passport is someone else.)
 */
function isLeadDuplicate(lead, t) {
  if (!lead || !t) return false;
  const self = String(t.relationship || '').trim().toLowerCase() === 'self';
  const sameName = !!normName(t.full_name) && normName(t.full_name) === normName(lead.full_name);
  const a = normPassport(lead.passport_number);
  const b = normPassport(t.passport_number);
  if (a && b) return a === b || (self && sameName);
  if(!self&&t.local_id)return false;
  return self || sameName;
}

const LEAD_COLUMNS = 'c.id, c.full_name, c.phone, c.date_of_birth, c.gender, c.nationality, c.passport_number, c.passport_issue_date, c.passport_expiry_date';

/** The booking holder's own customer record (null when the booking has none). */
function leadOf(db, bookingId) {
  return db.prepare(`SELECT ${LEAD_COLUMNS} FROM bookings b JOIN customers c ON c.id = b.customer_id WHERE b.id = ?`).get(bookingId) || null;
}

/**
 * The OTHER people named on a booking: every booking_travellers row except the ones that are just the booking holder
 * typed in again. Full traveller columns plus membership_id, in the order they were added. Every screen / report that
 * lists "the travellers of a booking" goes through this, so the lead is never listed twice.
 */
function travellersOf(db, bookingId) {
  const lead = leadOf(db, bookingId);
  const all = db.prepare(
    `SELECT bt.id AS membership_id, bt.notes AS booking_notes, t.* FROM booking_travellers bt
     JOIN travellers t ON t.id = bt.traveller_id WHERE bt.booking_id = ? ORDER BY bt.id`
  ).all(bookingId);
  return all.filter((t) => !isLeadDuplicate(lead, t));
}

/** True when the customer's own card was entered as a traveller (Travellers page / a "Self" row): the holder travels. */
function isLeadListed(db, customerId) {
  return !!db.prepare('SELECT 1 FROM traveller_lead_listing WHERE customer_id = ?').get(customerId);
}

/**
 * Everyone counted as a passenger of the booking: the lead (only when they were entered as a traveller, i.e. they travel -
 * a payer who does not travel is not a passenger) followed by the other named travellers. The lead comes from the customer
 * record (relationship "Self", is_lead = 1), never from a second traveller row.
 */
function passengersOf(db, bookingId) {
  const lead = leadOf(db, bookingId);
  const others = travellersOf(db, bookingId);
  if (lead && isLeadListed(db, lead.id)) {
    return [{ ...lead, id: null, is_lead: 1, relationship: 'Self', booking_notes: null, customer_id: lead.id }, ...others];
  }
  return others;
}

function bookingPeople(db, bookingId) {
  return { lead: leadOf(db, bookingId), travellers: travellersOf(db, bookingId) };
}

function listMembers(db, cfg, ownerId) {
  const owner = db.prepare(`SELECT * FROM ${cfg.ownerTable} WHERE id = ?`).get(ownerId);
  if (!owner) throw new Error('Record not found.');
  if (!owner.booking_id) return { linked: false, members: [] };
  const { lead, travellers } = bookingPeople(db, owner.booking_id);
  if (!lead) return { linked: false, members: [] };
  const saved = db.prepare(`SELECT * FROM ${cfg.table} WHERE ${cfg.fk} = ?`).all(ownerId);
  const hasSaved = saved.length > 0;
  const legacyId = cfg.legacyTravellerColumn ? owner[cfg.legacyTravellerColumn] : null;
  const legacyOnBooking = legacyId && travellers.some((t) => t.id === legacyId);

  const members = [];
  const leadRow = saved.find((g) => g.is_lead);
  members.push({
    is_lead: 1, traveller_id: null, name: lead.full_name, relationship: 'Lead (booking holder)',
    gender: lead.gender || '', nationality: lead.nationality || '',
    passport_number: lead.passport_number || '', passport_expiry_date: lead.passport_expiry_date || '',
    selected: hasSaved ? !!leadRow : !legacyOnBooking
  });
  for (const t of travellers) {
    const row = saved.find((g) => g.traveller_id === t.id);
    members.push({
      is_lead: 0, traveller_id: t.id, name: t.full_name, relationship: t.relationship || 'Traveller',
      gender: t.gender || '', nationality: t.nationality || '',
      passport_number: t.passport_number || '', passport_expiry_date: t.passport_expiry_date || '',
      selected: hasSaved ? !!row : (legacyOnBooking ? t.id === legacyId : true)
    });
  }
  return { linked: true, members };
}

/** Replace the list. `members` = [{ is_lead, traveller_id, selected }]. Someone not on the booking is refused. */
function saveMembers(db, cfg, ownerId, members) {
  const owner = db.prepare(`SELECT id, booking_id FROM ${cfg.ownerTable} WHERE id = ?`).get(ownerId);
  if (!owner) throw new Error('Record not found.');
  if (!owner.booking_id) throw new Error('Link this record to a booking first.');
  const onBooking = new Set(db.prepare('SELECT traveller_id FROM booking_travellers WHERE booking_id = ?').all(owner.booking_id).map((r) => r.traveller_id));
  // An empty list would read back as "everybody" (nothing saved = default), so it is refused instead of silently flipping.
  if (!(members || []).some((m) => m.selected)) throw new Error('Tick at least one person.');
  db.transaction(() => {
    db.prepare(`DELETE FROM ${cfg.table} WHERE ${cfg.fk} = ?`).run(ownerId);
    const ins = db.prepare(`INSERT INTO ${cfg.table} (${cfg.fk}, traveller_id, is_lead) VALUES (?, ?, ?)`);
    const seen = new Set();
    for (const m of members || []) {
      if (!m.selected) continue;
      if (!m.is_lead && !onBooking.has(m.traveller_id)) throw new Error('A selected person is not a traveller of this booking.');
      const key = m.is_lead ? 'lead' : m.traveller_id;
      if (seen.has(key)) continue;
      seen.add(key);
      ins.run(ownerId, m.is_lead ? null : m.traveller_id, m.is_lead ? 1 : 0);
    }
    // Keep the legacy single-person column in step only when exactly that person is left, so older screens still show a sensible name.
    if (cfg.legacyTravellerColumn) {
      const ticked = (members || []).filter((m) => m.selected && !m.is_lead);
      const leadTicked = (members || []).some((m) => m.selected && m.is_lead);
      if (ticked.length === 1 && !leadTicked) db.prepare(`UPDATE ${cfg.ownerTable} SET ${cfg.legacyTravellerColumn} = ? WHERE id = ?`).run(ticked[0].traveller_id, ownerId);
    }
  })();
  return { success: true };
}

module.exports = { bookingPeople, travellersOf, leadOf, isLeadListed, passengersOf, listMembers, saveMembers, isLeadDuplicate };
