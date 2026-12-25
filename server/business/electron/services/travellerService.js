const { getDb } = require('../../src/database/db');
const bookingHeadcount = require('./bookingHeadcount');
const passportRules = require('./passportRules');
const wf = require('./workflowSettings');
const { isLeadDuplicate, travellersOf } = require('./bookingMembers');
const leadMerge = require('./leadMerge');

const RELATIONSHIPS = ['Self', 'Spouse', 'Child', 'Parent', 'Sibling', 'Other'];

const TRAVELLER_FIELDS = [
  'customer_id','local_id','age_band','traveller_phone','emergency_phone', 'full_name', 'relationship', 'date_of_birth', 'gender', 'nationality',
  'passport_number', 'passport_issue_date', 'passport_expiry_date', 'passport_place_of_issue', 'passport_country', 'passport_scan_path', 'visa_status', 'notes'
];

function validate(payload) {
  if(payload.local_id!==undefined)payload.local_id=String(payload.local_id||'').toUpperCase().replace(/[^A-Z0-9]/g,'')||null;
  if (!payload.full_name || !payload.full_name.trim()) throw new Error('Traveller name is required.');
  if (payload.passport_issue_date && payload.passport_expiry_date) {
    if (new Date(payload.passport_expiry_date) < new Date(payload.passport_issue_date)) {
      throw new Error('Passport expiry date cannot be before the issue date.');
    }
  }
}


/**
 * Passport expiry against a booking's departure date. Blocks (throws) when the passport runs out before the trip starts;
 * returns a warning text when it is valid at departure but has less than the required months left (never blocks).
 */
function passportWarning(name, expiry, booking, { block = true } = {}) {
  if (!booking || !booking.departure_date || !expiry) return null;
  const trip=booking.id && getDb().prepare('SELECT booking_type,manual_travel_region,group_id,package_snapshot,return_date FROM bookings WHERE id=?').get(booking.id);
  if(trip && !require('./travelRules')(trip).passport)return null;
  const months = wf.num('wf_passport_months');
  const r = passportRules.expiryAgainstDeparture(expiry, booking.departure_date, months);
  if (r.level === 'block') {
    if (block) throw new Error(`${name}: ${r.message} (booking ${booking.booking_code || '#' + booking.id}). Renew the passport or correct the date.`);
    return `${name}: ${r.message}.`;
  }
  if (trip?.return_date && trip.return_date >= booking.departure_date) {
    const required = require('./readinessService').addMonths(trip.return_date, months);
    const ref = booking.booking_code || '#' + booking.id;
    if (expiry < trip.return_date) return `${name}: passport expires ${expiry} before return on ${trip.return_date} (${ref}). Renew before travel.`;
    if (required && expiry < required) return `${name}: passport expires ${expiry}. Booking ${ref} requires validity through ${required} based on the return date.`;
    return null;
  }
  if (r.level === 'warn') return `${name}: ${r.message}.`;
  return null;
}

/** Open bookings (not cancelled / completed) this traveller is on, with a departure date. */
function activeBookingsOf(db, travellerId) {
  return db.prepare(
    `SELECT b.id, b.booking_code, b.departure_date FROM booking_travellers bt JOIN bookings b ON b.id = bt.booking_id
     WHERE bt.traveller_id = ? AND b.status NOT IN ('Cancelled', 'Completed') AND b.departure_date IS NOT NULL AND b.departure_date <> ''`
  ).all(travellerId);
}

function list({ search = '', customerId = null, page = 1, pageSize = 25 } = {}) {
  const db = getDb();
  const conditions = [];
  const params = {};

  if (search && search.trim()) {
    conditions.push(`(t.full_name LIKE @q OR t.passport_number LIKE @q)`);
    params.q = `%${search.trim()}%`;
  }
  if (customerId) { conditions.push('t.customer_id = @customerId'); params.customerId = customerId; }

  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
  const total = db.prepare(`SELECT COUNT(*) AS c FROM travellers t ${where}`).get(params).c;
  const offset = (Math.max(1, page) - 1) * pageSize;

  const rows = db
    .prepare(
      `SELECT t.*, c.full_name AS customer_name,
        (SELECT COUNT(*) FROM booking_travellers bt WHERE bt.traveller_id = t.id) AS bookings_count
       FROM travellers t LEFT JOIN customers c ON c.id = t.customer_id
       ${where} ORDER BY t.created_at DESC, t.id DESC LIMIT @limit OFFSET @offset`
    )
    .all({ ...params, limit: pageSize, offset });

  return { rows, total, page, pageSize };
}

function get(id) {
  const db = getDb();
  const traveller = db
    .prepare(`SELECT t.*, c.full_name AS customer_name FROM travellers t LEFT JOIN customers c ON c.id = t.customer_id WHERE t.id = ?`)
    .get(id);
  if (!traveller) throw new Error('Traveller not found.');

  const bookings = db
    .prepare(
      `SELECT b.id, b.booking_code, b.booking_type, b.status, b.departure_date
       FROM booking_travellers bt JOIN bookings b ON b.id = bt.booking_id
       WHERE bt.traveller_id = ? ORDER BY b.created_at DESC`
    )
    .all(id);

  return { ...traveller, bookings };
}

function listByCustomer(customerId) {
  const db = getDb();
  const owner = db.prepare('SELECT id, full_name, passport_number FROM customers WHERE id = ?').get(customerId);
  return db.prepare('SELECT * FROM travellers WHERE customer_id = ? ORDER BY full_name').all(customerId).filter((t) => !isLeadDuplicate(owner, t));
}

function create(payload) {
  validate(payload);
  passportRules.assertPassportFree(payload.passport_number, { kind: 'traveller', ownerCustomerId: payload.customer_id, asSelf: String(payload.relationship || '').toLowerCase() === 'self', fullName: payload.full_name });
  const db = getDb();
  const params = {};
  for (const f of TRAVELLER_FIELDS) params[f] = payload[f] ?? null;

  const result = db
    .prepare(`INSERT INTO travellers (${TRAVELLER_FIELDS.join(', ')}) VALUES (${TRAVELLER_FIELDS.map((f) => `@${f}`).join(', ')})`)
    .run(params);

  db.prepare(
    `INSERT INTO audit_logs (action, record_type, record_id, description) VALUES ('Traveller Created', 'traveller', ?, ?)`
  ).run(result.lastInsertRowid, `Traveller "${payload.full_name}" created`);

  return { id: result.lastInsertRowid };
}

function update(id, payload) {
  validate(payload);
  const db = getDb();
  const existing = db.prepare('SELECT id, full_name, customer_id, relationship, passport_number, passport_expiry_date FROM travellers WHERE id = ?').get(id);
  if (!existing) throw new Error('Traveller not found.');
  if (payload.passport_number !== undefined) {
    passportRules.assertPassportFree(payload.passport_number, {
      kind: 'traveller', selfId: Number(id),
      ownerCustomerId: payload.customer_id !== undefined ? payload.customer_id : existing.customer_id,
      asSelf: String((payload.relationship !== undefined ? payload.relationship : existing.relationship) || '').toLowerCase() === 'self',
      fullName: payload.full_name || existing.full_name,
      previous: existing.passport_number
    });
  }
  // a changed expiry date must still cover the departure of every open booking this person is on
  const warnings = [];
  if (payload.passport_expiry_date !== undefined && payload.passport_expiry_date !== existing.passport_expiry_date) {
    const name = payload.full_name || existing.full_name;
    for (const b of activeBookingsOf(db, id)) {
      const w = passportWarning(name, payload.passport_expiry_date, b);
      if (w) warnings.push(w);
    }
  }

  const params = { id };
  const sets = [];
  for (const f of TRAVELLER_FIELDS) {
    if (payload[f] !== undefined) { sets.push(`${f} = @${f}`); params[f] = payload[f]; }
  }
  sets.push("updated_at = datetime('now')");
  db.prepare(`UPDATE travellers SET ${sets.join(', ')} WHERE id = @id`).run(params);

  db.prepare(
    `INSERT INTO audit_logs (action, record_type, record_id, description) VALUES ('Traveller Updated', 'traveller', ?, ?)`
  ).run(id, `Traveller #${id} updated`);

  return warnings.length ? { success: true, warnings } : { success: true };
}

function remove(id) {
  const db = getDb();
  const linked = db.prepare('SELECT COUNT(*) AS c FROM booking_travellers WHERE traveller_id = ?').get(id).c;
  if (linked > 0) throw new Error('This traveller is linked to existing bookings and cannot be deleted.');
  const docs = db.prepare('SELECT COUNT(*) AS c FROM documents WHERE traveller_id = ?').get(id).c;
  if (docs > 0) throw new Error(`This traveller has ${docs} document${docs === 1 ? '' : 's'} on file. Delete the document${docs === 1 ? '' : 's'} first.`);
  const traveller = db.prepare('SELECT full_name FROM travellers WHERE id = ?').get(id);
  db.prepare('DELETE FROM travellers WHERE id = ?').run(id);
  db.prepare(
    `INSERT INTO audit_logs (action, record_type, record_id, description) VALUES ('Record Deleted', 'traveller', ?, ?)`
  ).run(id, `Traveller "${traveller?.full_name || id}" deleted`);
  return { success: true };
}

function addToBooking(bookingId, travellerId, notes) {
  const db = getDb();
  // The booking holder is already on the booking as the lead. If this traveller row IS the holder typed in again, its details
  // go onto the lead's customer record (blank fields only) and nothing is added a second time.
  if(db.prepare('SELECT id FROM bookings WHERE id=? AND party_ref IS NOT NULL').get(bookingId))throw Error('Use Passenger desk to add another passenger.');
  const asLead = db.prepare('SELECT b.customer_id FROM bookings b WHERE b.id = ?').get(bookingId);
  if (asLead) {
    const lead = db.prepare('SELECT id, full_name, passport_number FROM customers WHERE id = ?').get(asLead.customer_id);
    const person = db.prepare('SELECT * FROM travellers WHERE id = ?').get(travellerId);
    if (lead && person && isLeadDuplicate(lead, person)) {
      return db.transaction(() => {
        leadMerge.absorbIdentity(db, lead.id, person);
        leadMerge.markListed(db, lead.id);
        return { id: null, lead: true };
      })();
    }
  }
  const exists = db.prepare('SELECT id FROM booking_travellers WHERE booking_id = ? AND traveller_id = ?').get(bookingId, travellerId);
  if (exists) throw new Error('This traveller is already on that booking.');
  // passport must outlast the departure (blocks); a short remainder only warns
  const booking = db.prepare('SELECT id, booking_code, departure_date, status FROM bookings WHERE id = ?').get(bookingId);
  const person = db.prepare('SELECT full_name, passport_expiry_date FROM travellers WHERE id = ?').get(travellerId);
  const warnings = [];
  if (booking && person && !['Cancelled', 'Completed'].includes(booking.status)) {
    const w = passportWarning(person.full_name, person.passport_expiry_date, booking);
    if (w) warnings.push(w);
  }
  return db.transaction(() => {
    const result = db.prepare('INSERT INTO booking_travellers (booking_id, traveller_id, notes) VALUES (?, ?, ?)').run(bookingId, travellerId, notes || null);
    bookingHeadcount.raiseToNamed(db, bookingId); // the headcount (and the group seats) never sit below the people named
    return warnings.length ? { id: result.lastInsertRowid, warnings } : { id: result.lastInsertRowid };
  })();
}

/**
 * The booking holder is already on the booking (with gender, passport, expiry and nationality from their customer record),
 * so typing them in again as a traveller would double-count them. Used by the Travellers drawers when staff add a person.
 */
function assertNotLead(bookingId, travellerId) {
  const db = getDb();
  const lead = db.prepare('SELECT c.id, c.full_name, c.passport_number FROM bookings b JOIN customers c ON c.id = b.customer_id WHERE b.id = ?').get(bookingId);
  const t = db.prepare('SELECT full_name, relationship, passport_number FROM travellers WHERE id = ?').get(travellerId);
  if (lead && t && isLeadDuplicate(lead, t)) {
    throw new Error(`${t.full_name} is already on this booking as the Lead (booking holder) with passport details from their customer record. No need to add them as a traveller again.`);
  }
}

function removeFromBooking(membershipId) {
  const db = getDb();
  const m = db.prepare('SELECT booking_id, traveller_id FROM booking_travellers WHERE id = ?').get(membershipId);
  db.transaction(() => {
    if (m) {
      // keep the booking's flights / hotel stays consistent: someone no longer on the booking can't stay on them
      db.prepare('DELETE FROM flight_travellers WHERE traveller_id = ? AND flight_id IN (SELECT id FROM flights WHERE booking_id = ?)').run(m.traveller_id, m.booking_id);
      db.prepare('DELETE FROM hotel_guests WHERE traveller_id = ? AND hotel_id IN (SELECT id FROM hotels WHERE booking_id = ?)').run(m.traveller_id, m.booking_id);
      // ... and from the vehicles and ziyarat / other services of this booking
      db.prepare('DELETE FROM transportation_travellers WHERE traveller_id = ? AND transportation_id IN (SELECT id FROM transportation WHERE booking_id = ?)').run(m.traveller_id, m.booking_id);
      db.prepare('DELETE FROM other_service_travellers WHERE traveller_id = ? AND other_service_id IN (SELECT id FROM other_services WHERE booking_id = ?)').run(m.traveller_id, m.booking_id);
      db.prepare('UPDATE other_services SET traveller_id = NULL WHERE traveller_id = ? AND booking_id = ?').run(m.traveller_id, m.booking_id);
    }
    db.prepare('DELETE FROM booking_travellers WHERE id = ?').run(membershipId);
    if(m){
      const b=db.prepare('SELECT * FROM bookings WHERE id=? FOR UPDATE').get(m.booking_id);
      if(b?.group_id && b.status!=='Cancelled'){
        require('./departureDesk').releaseRooms(db,b.group_type,b.group_id);
        const left=require('./bookingMembers').travellersOf(db,b.id).length+1;
        if(!b.lap_infants && b.number_of_passengers===left+1){
          db.prepare('UPDATE bookings SET number_of_passengers=? WHERE id=?').run(left,b.id);
          require('./groupBookingLink').sync(db,b.id);
        }
      }
    }
  })();
  return { success: true };
}

/** The OTHER people named on a booking (the booking holder is the lead and is never listed here). */
function listForBooking(bookingId) {
  const db = getDb();
  return travellersOf(db, bookingId)
    .map(({ booking_notes, ...t }) => t)
    .sort((a, b) => String(a.full_name).localeCompare(String(b.full_name)));
}


// ---------------------------------------------------------------------------
// Grouped view: ONE entry per customer, with all of that customer's travellers inside it.
// Each person is still stored as its own `travellers` row (flights / hotels / visas / quotations all
// point at individual travellers), but the Travellers page shows and edits them as one group.
// A traveller with no linked customer is shown as a group of one.
// ---------------------------------------------------------------------------
const MEMBER_FIELDS = TRAVELLER_FIELDS.filter((f) => f !== 'customer_id');

function groupBookings(db, memberIds) {
  if (!memberIds.length) return [];
  return db
    .prepare(
      `SELECT DISTINCT b.id, b.booking_code, b.booking_type, b.status, b.departure_date
       FROM booking_travellers bt JOIN bookings b ON b.id = bt.booking_id
       WHERE bt.traveller_id IN (${memberIds.map(() => '?').join(',')}) ORDER BY b.id DESC`
    )
    .all(...memberIds);
}

const LEAD_COLS = 'id, full_name, phone,cnic,travel_band,emergency_contact, date_of_birth, gender, nationality, passport_number, passport_issue_date, passport_expiry_date';

/** The customer's own card on the Travellers page: the booking holder, taken straight from the customer record. */
function leadCard(db, customerId) {
  const c = db.prepare(`SELECT ${LEAD_COLS} FROM customers WHERE id = ?`).get(customerId);
  return c ? { ...c, relationship: 'Self', is_lead: true } : null;
}

/** A customer's companions: every traveller of theirs except a repeat of the holder (that one lives on the customer record). */
function companionsOf(db, customerId) {
  const owner = db.prepare('SELECT id, full_name, passport_number FROM customers WHERE id = ?').get(customerId);
  return db.prepare('SELECT * FROM travellers WHERE customer_id = ? ORDER BY id').all(customerId).filter((t) => !isLeadDuplicate(owner, t));
}

/**
 * One entry per customer. A customer is listed when they have companions or their own card was saved on this page.
 * A traveller with no linked customer is a group of one.
 */
const GROUP_SOURCE = `
  SELECT CASE WHEN t.customer_id IS NULL THEN 'T' || t.id ELSE 'C' || t.customer_id END AS gkey, t.customer_id AS customer_id,
         t.id AS first_id, t.created_at AS ts, t.full_name AS pname, t.passport_number AS ppass, c.full_name AS cname
  FROM travellers t LEFT JOIN customers c ON c.id = t.customer_id
  UNION ALL
  SELECT 'C' || l.customer_id, l.customer_id, 0, l.created_at, c.full_name, c.passport_number, c.full_name
  FROM traveller_lead_listing l JOIN customers c ON c.id = l.customer_id`;

function listGroups({ search = '', page = 1, pageSize = 15 } = {}) {
  const db = getDb();
  const params = {};
  let where = '';
  if (search && search.trim()) {
    where = `WHERE (pname LIKE @q OR ppass LIKE @q OR cname LIKE @q)`;
    params.q = `%${search.trim()}%`;
  }
  const total = db.prepare(`SELECT COUNT(DISTINCT gkey) AS c FROM (${GROUP_SOURCE}) ${where}`).get(params).c;
  const offset = (Math.max(1, page) - 1) * pageSize;
  const keys = db
    .prepare(
      `SELECT gkey, MIN(customer_id) AS customer_id, MIN(first_id) AS first_id, MAX(ts) AS last_created
       FROM (${GROUP_SOURCE}) ${where}
       GROUP BY gkey ORDER BY last_created DESC, first_id DESC LIMIT @limit OFFSET @offset`
    )
    .all({ ...params, limit: pageSize, offset });

  const rows = keys.map((k) => {
    const members = k.customer_id
      ? companionsOf(db, k.customer_id)
      : db.prepare('SELECT * FROM travellers WHERE id = ?').all(k.first_id);
    const customer = k.customer_id ? db.prepare('SELECT id, full_name FROM customers WHERE id = ?').get(k.customer_id) : null;
    const bookings = groupBookings(db, members.map((m) => m.id));
    return {
      key: k.gkey,
      customer_id: k.customer_id || null,
      traveller_id: k.customer_id ? null : k.first_id,
      customer_name: customer ? customer.full_name : null,
      lead: k.customer_id ? leadCard(db, k.customer_id) : null,
      members,
      // companions: the bookings they are on. A customer with only their own card: all their bookings (the holder is on every one).
      bookings: k.customer_id && !members.length ? bookingsForCustomer(k.customer_id) : bookings
    };
  });
  return { rows, total, page, pageSize };
}

/** Everything the group form needs: the customer's own card (lead), their companions, their bookings and which are linked. */
function getGroup({ customerId = null, travellerId = null } = {}) {
  const db = getDb();
  let members;
  let customer = null;
  let lead = null;
  if (customerId) {
    customer = db.prepare('SELECT id, full_name FROM customers WHERE id = ?').get(customerId);
    if (!customer) throw new Error('Customer not found.');
    lead = leadCard(db, customerId);
    members = companionsOf(db, customerId);
  } else {
    members = db.prepare('SELECT * FROM travellers WHERE id = ?').all(travellerId);
    if (!members.length) throw new Error('Traveller not found.');
  }
  const available = customerId
    ? db.prepare('SELECT id, booking_code, booking_type, status, departure_date FROM bookings WHERE customer_id = ? ORDER BY id DESC').all(customerId)
    : [];
  const linked = groupBookings(db, members.map((m) => m.id));
  for(const b of available)b.domestic=!require('./travelRules')(db.prepare('SELECT booking_type,manual_travel_region,group_id,package_snapshot FROM bookings WHERE id=?').get(b.id)).passport;
  return { customer, lead, members, available_bookings: available, linked_booking_ids: linked.map((b) => b.id) };
}

function bookingsForCustomer(customerId) {
  const db = getDb();
  return db.prepare('SELECT id, booking_code, booking_type, status, departure_date FROM bookings WHERE customer_id = ? ORDER BY id DESC').all(customerId);
}

/**
 * Open bookings of the customer whose passport check applies to the holder: a changed expiry date must still cover them.
 * (Warns only - the holder's record is edited on the customer page too, which never blocks.)
 */
function leadPassportWarnings(db, customerId, name, expiry) {
  const out = [];
  for (const b of db.prepare(`SELECT id, booking_code, departure_date FROM bookings WHERE customer_id = ? AND status NOT IN ('Cancelled', 'Completed') AND departure_date IS NOT NULL AND departure_date <> ''`).all(customerId)) {
    const w = passportWarning(name, expiry, b, { block: false });
    if (w) out.push(w);
  }
  return out;
}

/**
 * Saves a customer's whole traveller group in one go.
 *   payload = { customer_id, lead?: { ...fields }, members: [{ id?, full_name, ...fields }], removed_ids: [], booking_ids: [] }
 * - the LEAD (the customer themselves) is never a traveller row: their gender / passport / expiry / nationality are written
 *   onto the customer record, so every booking, visa, flight and voucher shows the same data. A member that is the holder typed
 *   in again (relationship "Self", same passport, same name) is treated as the lead, never saved as a second person;
 * - members with an id are updated, the rest are created under the customer
 * - removed_ids are taken off their bookings and deleted
 * - booking_ids = the customer's bookings the companions should appear on (others of the customer are unlinked)
 */
function saveGroup(payload) {
  const customerId = Number(payload.customer_id);
  if (!customerId) throw new Error('Please select a customer.');
  const db = getDb();
  const owner = db.prepare('SELECT id, full_name, passport_number, passport_expiry_date FROM customers WHERE id = ?').get(customerId);
  if (!owner) throw new Error('Customer not found.');

  const given = Array.isArray(payload.members) ? payload.members : [];
  let leadData = payload.lead && typeof payload.lead === 'object' ? { ...payload.lead } : null;
  const members = [];
  for (const m of given) {
    if (m.is_lead || isLeadDuplicate(owner, m)) { leadData = { ...(leadData || {}), ...m }; if (m.id) members.push({ ...m, _foldIntoLead: true }); continue; }
    members.push(m);
  }
  if (!members.some((m) => !m._foldIntoLead) && !leadData && !(payload.removed_ids || []).length) throw new Error('Add at least one traveller.');
  members.filter((m) => !m._foldIntoLead).forEach(validate);
  const bookingIds = (payload.booking_ids || []).map(Number);
  const removedIds = (payload.removed_ids || []).map(Number);

  const customerBookingIds = bookingsForCustomer(customerId).map((b) => b.id);
  for (const id of bookingIds) {
    if (!customerBookingIds.includes(id)) throw new Error('A selected booking does not belong to this customer.');
  }

  const warnings = [];
  const tx = db.transaction(() => {
    // 0. the lead: their card is the customer record
    if (leadData) {
      if(leadData.travel_band!==undefined)db.prepare('UPDATE customers SET travel_band=? WHERE id=?').run(leadData.travel_band||null,customerId);
      const typed = {};
      for (const f of leadMerge.LEAD_FIELDS) if (leadData[f] !== undefined) typed[f] = leadData[f] === '' ? null : leadData[f];
      if (typed.passport_number !== undefined) {
        passportRules.assertPassportFree(typed.passport_number, { kind: 'customer', selfId: customerId, previous: owner.passport_number, fullName: owner.full_name });
      }
      if (typed.passport_issue_date && typed.passport_expiry_date && new Date(typed.passport_expiry_date) < new Date(typed.passport_issue_date)) {
        throw new Error('Passport expiry date cannot be before the issue date.');
      }
      leadMerge.absorbIdentity(db, customerId, typed, { overwrite: true });
      if (typed.passport_expiry_date) {
        warnings.push(...leadPassportWarnings(db, customerId, owner.full_name, typed.passport_expiry_date));
      }
    }
    leadMerge.markListed(db, customerId);
    // a repeat of the holder that was already saved as a traveller row (older data) is folded away
    for (const m of members.filter((x) => x._foldIntoLead)) {
      for (const link of db.prepare('SELECT booking_id FROM booking_travellers WHERE traveller_id = ?').all(m.id)) {
        const b = db.prepare('SELECT customer_id FROM bookings WHERE id = ?').get(link.booking_id);
        if (b && b.customer_id === customerId) leadMerge.foldIntoLead(db, link.booking_id, m.id, { notes: warnings });
      }
      leadMerge.retireIfUnused(db, m.id);
    }
    // 1. removals
    for (const id of removedIds) {
      const t = db.prepare('SELECT id, full_name, customer_id FROM travellers WHERE id = ?').get(id);
      if (!t || t.customer_id !== customerId) continue;
      for (const m of db.prepare('SELECT id FROM booking_travellers WHERE traveller_id = ?').all(id)) removeFromBooking(m.id);
      try { remove(id); } catch (e) {
        throw new Error(`"${t.full_name}" is used elsewhere (visa, quotation, etc.) and cannot be removed.`);
      }
    }
    // 2. create / update companions
    const ids = [];
    for (const m of members.filter((x) => !x._foldIntoLead)) {
      const data = { customer_id: customerId };
      for (const f of MEMBER_FIELDS) data[f] = m[f] === '' ? null : m[f];
      if (m.id) {
        const own = db.prepare('SELECT customer_id FROM travellers WHERE id = ?').get(m.id);
        if (!own || own.customer_id !== customerId) throw new Error('Traveller does not belong to this customer.');
        const r = update(m.id, data);
        if (r.warnings) warnings.push(...r.warnings);
        ids.push(Number(m.id));
      } else {
        ids.push(create({ ...data, full_name: m.full_name }).id);
      }
    }
    // 3. booking links: every companion on every selected booking; unselected bookings of this customer unlinked.
    //    (The lead needs no link: they are on every booking of theirs.)
    for (const bId of customerBookingIds) {
      const wanted = bookingIds.includes(bId);
      for (const tId of ids) {
        const link = db.prepare('SELECT id FROM booking_travellers WHERE booking_id = ? AND traveller_id = ?').get(bId, tId);
        if (wanted && !link) { const r = addToBooking(bId, tId, null); if (r.warnings) warnings.push(...r.warnings); }
        if (!wanted && link) removeFromBooking(link.id);
      }
    }
    db.prepare(
      `INSERT INTO audit_logs (action, record_type, record_id, description) VALUES ('Traveller Group Saved', 'customer', ?, ?)`
    ).run(customerId, `${ids.length} traveller(s) saved for customer #${customerId}`);
    return ids;
  });
  const savedIds = tx();
  return warnings.length ? { ids: savedIds, warnings: [...new Set(warnings)] } : { ids: savedIds };
}

/**
 * Delete a whole group from the Travellers page: the companions (refused while they are on a booking or have documents) and
 * the customer's own card from the list. The customer record itself is never deleted.
 */
function deleteGroup({ customerId = null, travellerId = null } = {}) {
  const db = getDb();
  const people = customerId ? companionsOf(db, customerId) : db.prepare('SELECT * FROM travellers WHERE id = ?').all(travellerId);
  for (const m of people) {
    if (db.prepare('SELECT COUNT(*) AS c FROM booking_travellers WHERE traveller_id = ?').get(m.id).c) {
      throw new Error('Remove the travellers from their bookings first (Edit → untick the bookings).');
    }
  }
  db.transaction(() => {
    for (const m of people) remove(m.id);
    if (customerId) db.prepare('DELETE FROM traveller_lead_listing WHERE customer_id = ?').run(customerId);
  })();
  return { success: true };
}

module.exports = {
  listGroups, getGroup, saveGroup, deleteGroup, bookingsForCustomer,
  RELATIONSHIPS, list, get, listByCustomer, create, update, remove,
  addToBooking, assertNotLead, removeFromBooking, listForBooking
};
