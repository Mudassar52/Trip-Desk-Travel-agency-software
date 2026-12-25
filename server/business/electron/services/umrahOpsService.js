const { getDb } = require('../../src/database/db');
const settingsService = require('./settingsService');
const profitService = require('./profitService');
const { escapeHtml } = require('./templateEngine');
const { shell, kv, agencyBlockHtml } = require('./voucherService');

/**
 * Umrah / Hajj operations: who is in a group, their documents, who sleeps where (with capacity), the group leader,
 * the printable manifest and the group's profit.
 * A "person" is a customer (traveller_id NULL) or one of a booking's travellers (traveller_id set). A group's people are
 * the customers / travellers of its (non-cancelled) bookings, plus customers added to the group list by hand.
 */
const GROUPS = {
  Umrah: { parent: 'umrah_groups', junction: 'umrah_group_passengers' },
  Hajj: { parent: 'hajj_groups', junction: 'hajj_group_pilgrims' }
};
const ROOM_CAPACITY = { Single: 1, Double: 2, Triple: 3, Quad: 4, Quint: 5 };
const DOC_TYPES = ['Passport', 'Visa', 'CNIC', 'Photo', 'Vaccination', 'Other'];
const DOC_STATUSES = ['Pending', 'Received', 'Verified', 'Rejected'];
const REQUIRED_DOCS = ['Passport', 'Visa', 'Photo'];
const PASSPORT_MONTHS = 6; // a passport must be valid this many months after the group's return/departure date

function group(db, type, id) {
  const g = GROUPS[type];
  if (!g) throw new Error('Group type must be Umrah or Hajj.');
  const row = db.prepare(`SELECT * FROM ${g.parent} WHERE id = ?`).get(id);
  if (!row) throw new Error(`${type} group not found.`);
  return row;
}
const key = (cid, tid) => `${cid}:${tid || 0}`;

/** Everyone travelling in the group, each with passport details and (if any) rooms. */
function people(type, groupId) {
  const db = getDb();
  group(db, type, groupId);
  const map = new Map();
  const add = (p) => { const k = key(p.customer_id, p.traveller_id); if (!map.has(k)) map.set(k, { ...p, rooms: [] }); };
  const bookings = db.prepare("SELECT id, customer_id, booking_code FROM bookings WHERE group_type = ? AND group_id = ? AND status != 'Cancelled'").all(type, groupId);
  for (const b of bookings) {
    const c = db.prepare('SELECT id, full_name, phone, passport_number, passport_expiry_date FROM customers WHERE id = ?').get(b.customer_id);
    if (c) add({ customer_id: c.id, traveller_id: null, name: c.full_name, phone: c.phone, passport_number: c.passport_number, passport_expiry_date: c.passport_expiry_date, booking_code: b.booking_code });
    for (const t of require('./bookingMembers').travellersOf(db, b.id)) {
      add({ customer_id: b.customer_id, traveller_id: t.id, name: t.full_name, phone: c && c.phone, passport_number: t.passport_number, passport_expiry_date: t.passport_expiry_date, booking_code: b.booking_code });
    }
  }
  const handAdded = db.prepare(`SELECT c.id, c.full_name, c.phone, c.passport_number, c.passport_expiry_date FROM ${GROUPS[type].junction} j JOIN customers c ON c.id = j.customer_id WHERE j.group_id = ?`).all(groupId);
  for (const c of handAdded) add({ customer_id: c.id, traveller_id: null, name: c.full_name, phone: c.phone, passport_number: c.passport_number, passport_expiry_date: c.passport_expiry_date, booking_code: null });
  const asg = db.prepare('SELECT a.customer_id, a.traveller_id, r.hotel_name, r.room_no, r.room_type FROM room_assignments a JOIN rooms r ON r.id = a.room_id WHERE r.group_type = ? AND r.group_id = ?').all(type, groupId);
  for (const a of asg) { const p = map.get(key(a.customer_id, a.traveller_id)); if (p) p.rooms.push({ hotel_name: a.hotel_name, room_no: a.room_no, room_type: a.room_type }); }
  return [...map.values()].sort((a, b) => String(a.name).localeCompare(String(b.name)));
}

// ---------------------------------------------------------------- leader
function setLeader(type, groupId, { customer_id = null, name = null, phone = null } = {}) {
  const db = getDb();
  group(db, type, groupId);
  let leaderName = name ? String(name).trim() : null; let leaderPhone = phone ? String(phone).trim() : null;
  if (customer_id) {
    const c = db.prepare('SELECT full_name, phone FROM customers WHERE id = ?').get(customer_id);
    if (!c) throw new Error('Leader customer not found.');
    leaderName = leaderName || c.full_name; leaderPhone = leaderPhone || c.phone;
  }
  if (!leaderName) throw new Error('Choose a customer or type the leader\'s name.');
  db.prepare(`UPDATE ${GROUPS[type].parent} SET leader_customer_id = ?, leader_name = ?, leader_phone = ? WHERE id = ?`).run(customer_id || null, leaderName, leaderPhone, groupId);
  return { success: true, leader_name: leaderName };
}
function clearLeader(type, groupId) {
  const db = getDb(); group(db, type, groupId);
  db.prepare(`UPDATE ${GROUPS[type].parent} SET leader_customer_id = NULL, leader_name = NULL, leader_phone = NULL WHERE id = ?`).run(groupId);
  return { success: true };
}

// ---------------------------------------------------------------- documents
function checkDoc(p) {
  if (!p.customer_id) throw new Error('Select the customer this document belongs to.');
  if (!DOC_TYPES.includes(p.doc_type)) throw new Error(`Document type must be one of: ${DOC_TYPES.join(', ')}.`);
  if (p.status && !DOC_STATUSES.includes(p.status)) throw new Error('Invalid document status.');
  for (const f of ['issue_date', 'expiry_date']) if (p[f] && !/^\d{4}-\d{2}-\d{2}$/.test(String(p[f]))) throw new Error('Dates must look like YYYY-MM-DD.');
  require('./validation').assertValidDate(p.issue_date,'Issue date');
  require('./validation').assertValidDate(p.expiry_date,'Expiry date');
  if (p.issue_date && p.expiry_date && p.expiry_date < p.issue_date) throw new Error('The expiry date is before the issue date.');
}
function addDocument(p) {
  checkDoc(p);
  const db = getDb();
  if (p.traveller_id) {
    const t = db.prepare('SELECT customer_id FROM travellers WHERE id = ?').get(p.traveller_id);
    if (!t || t.customer_id !== Number(p.customer_id)) throw new Error('That traveller does not belong to this customer.');
  }
  const id = db.prepare('INSERT INTO person_documents (customer_id, traveller_id, doc_type, doc_number, issue_date, expiry_date, status, notes) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run(p.customer_id, p.traveller_id || null, p.doc_type, p.doc_number || null, p.issue_date || null, p.expiry_date || null, p.status || 'Pending', p.notes || null).lastInsertRowid;
  return { id };
}
function updateDocument(id, p) {
  const db = getDb();
  const cur = db.prepare('SELECT * FROM person_documents WHERE id = ?').get(id);
  if (!cur) throw new Error('Document not found.');
  const m = { ...cur, ...p }; checkDoc(m);
  db.prepare('UPDATE person_documents SET doc_type = ?, doc_number = ?, issue_date = ?, expiry_date = ?, status = ?, notes = ? WHERE id = ?')
    .run(m.doc_type, m.doc_number || null, m.issue_date || null, m.expiry_date || null, m.status, m.notes || null, id);
  return { success: true };
}
function removeDocument(id) {
  const r = getDb().prepare('DELETE FROM person_documents WHERE id = ?').run(id);
  if (!r.changes) throw new Error('Document not found.');
  return { success: true };
}
function listDocuments({ customerId, travellerId = null }) {
  return getDb().prepare('SELECT * FROM person_documents WHERE customer_id = ? AND ((? IS NULL AND traveller_id IS NULL) OR traveller_id = ?) ORDER BY doc_type, id').all(customerId, travellerId, travellerId);
}

const addMonths = (db, date, n) => db.prepare("SELECT date(?, ?) AS d").get(date, `+${n} months`).d;

/** Per person: which required documents are in (Received/Verified), which are missing, and whether the passport is valid long enough. */
function checklist(type, groupId, required = REQUIRED_DOCS) {
  const db = getDb();
  const g = group(db, type, groupId);
  const mustBeValidTo = g.return_date || g.departure_date ? addMonths(db, String(g.return_date || g.departure_date).slice(0, 10), PASSPORT_MONTHS) : null;
  const rows = people(type, groupId).map((p) => {
    const docs = listDocuments({ customerId: p.customer_id, travellerId: p.traveller_id });
    const have = (t) => docs.find((d) => d.doc_type === t && ['Received', 'Verified'].includes(d.status));
    const missing = required.filter((t) => !have(t));
    // The passport expiry comes from the passport document if there is one, otherwise from the passport fields on the profile.
    const passportDoc = docs.find((d) => d.doc_type === 'Passport' && d.expiry_date);
    const expiry = (passportDoc && passportDoc.expiry_date) || (p.passport_expiry_date ? String(p.passport_expiry_date).slice(0, 10) : null);
    let passportProblem = null;
    if (!expiry) passportProblem = 'No passport expiry date on file';
    else if (mustBeValidTo && expiry < mustBeValidTo) passportProblem = `Passport expires ${expiry}; it must be valid until ${mustBeValidTo} (${PASSPORT_MONTHS} months after travel)`;
    return { customer_id: p.customer_id, traveller_id: p.traveller_id, name: p.name, missing, passportExpiry: expiry, passportProblem, complete: missing.length === 0 && !passportProblem };
  });
  return { required, passportMustBeValidTo: mustBeValidTo, rows, complete: rows.filter((r) => r.complete).length, total: rows.length };
}

/** Documents that expire within `days` (or already have), across everyone. */
function expiringDocuments(days = 90) {
  return getDb().prepare(
    `SELECT d.*, c.full_name AS customer_name, t.full_name AS traveller_name, CAST(julianday(d.expiry_date) - julianday('now') AS INTEGER) AS days_left
       FROM person_documents d JOIN customers c ON c.id = d.customer_id LEFT JOIN travellers t ON t.id = d.traveller_id
      WHERE d.expiry_date IS NOT NULL AND d.status != 'Rejected' AND julianday(d.expiry_date) - julianday('now') <= ? ORDER BY d.expiry_date`
  ).all(days);
}

// ---------------------------------------------------------------- rooming
function createRoom(p) {
  const db = getDb();
  group(db, p.group_type, p.group_id);
  if (!p.hotel_name || !String(p.hotel_name).trim()) throw new Error('Hotel name is required.');
  if (!p.room_no || !String(p.room_no).trim()) throw new Error('Room number is required.');
  if (!Object.hasOwn(ROOM_CAPACITY,p.room_type)) throw new Error(`Room type must be one of: ${Object.keys(ROOM_CAPACITY).join(', ')}.`);
  const capacity = p.capacity!=null && p.capacity!=='' ? Number(p.capacity) : ROOM_CAPACITY[p.room_type];
  if (!Number.isInteger(capacity) || capacity < 1 || capacity > 8) throw new Error('Capacity must be between 1 and 8 beds.');
  try {
    return { id: db.prepare('INSERT INTO rooms (group_type, group_id, hotel_name, city, room_no, room_type, capacity, notes) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(p.group_type, p.group_id, String(p.hotel_name).trim(), p.city || null, String(p.room_no).trim(), p.room_type, capacity, p.notes || null).lastInsertRowid };
  } catch (e) {
    if (/UNIQUE/i.test(e.message)) throw new Error(`Room ${p.room_no} already exists at ${p.hotel_name} for this group.`);
    throw e;
  }
}
function updateRoom(id, p) {
  const db = getDb();
  const r = db.prepare('SELECT * FROM rooms WHERE id = ?').get(id);
  if (!r) throw new Error('Room not found.');
  const used = db.prepare('SELECT COUNT(*) AS c FROM room_assignments WHERE room_id = ?').get(id).c;
  const capacity = p.capacity!=null && p.capacity!=='' ? Number(p.capacity) : r.capacity;
  if (!Number.isInteger(capacity) || capacity < 1 || capacity > 8) throw new Error('Capacity must be between 1 and 8 beds.');
  if (p.room_type!==undefined&&!Object.hasOwn(ROOM_CAPACITY,p.room_type))throw Error('Invalid room type.');
  if (p.room_no!==undefined&&!String(p.room_no??'').trim())throw Error('Room number is required.');
  if (capacity < used) throw new Error(`${used} people are already in this room; move some out before reducing it to ${capacity} bed(s).`);
  db.prepare('UPDATE rooms SET room_no = ?, room_type = ?, capacity = ?, notes = ? WHERE id = ?').run(p.room_no || r.room_no, p.room_type || r.room_type, capacity, p.notes ?? r.notes, id);
  return { success: true };
}
function removeRoom(id) {
  const db = getDb();
  if (db.prepare('SELECT COUNT(*) AS c FROM room_assignments WHERE room_id = ?').get(id).c) throw new Error('This room has people in it. Move them out first.');
  if (!db.prepare('DELETE FROM rooms WHERE id = ?').run(id).changes) throw new Error('Room not found.');
  return { success: true };
}
function assign(roomId,p){
  return getDb().transaction(()=>assignLocked(roomId,p))();
}
function assignLocked(roomId, { customer_id, traveller_id = null }) {
  const db = getDb();
  const room = db.prepare('SELECT * FROM rooms WHERE id = ? FOR UPDATE').get(roomId);
  if (!room) throw new Error('Room not found.');
  db.prepare('SELECT id FROM customers WHERE id=? FOR UPDATE').get(customer_id);
  const person = people(room.group_type, room.group_id).find((p) => p.customer_id === Number(customer_id) && (p.traveller_id || null) === (traveller_id ? Number(traveller_id) : null));
  if (!person) throw new Error('That person is not travelling in this group.');
  const used = db.prepare('SELECT COUNT(*) AS c FROM room_assignments WHERE room_id = ?').get(roomId).c;
  if (used >= room.capacity) throw new Error(`Room ${room.room_no} (${room.room_type}) is full: ${room.capacity} of ${room.capacity} beds taken.`);
  const clash = db.prepare(
    `SELECT r.room_no FROM room_assignments a JOIN rooms r ON r.id = a.room_id
      WHERE r.group_type = ? AND r.group_id = ? AND r.hotel_name = ? AND a.customer_id = ? AND ((a.traveller_id IS NULL AND ? IS NULL) OR a.traveller_id = ?)`
  ).get(room.group_type, room.group_id, room.hotel_name, person.customer_id, person.traveller_id, person.traveller_id);
  if (clash) throw new Error(`${person.name} is already in room ${clash.room_no} at ${room.hotel_name}.`);
  db.prepare('INSERT INTO room_assignments (room_id, customer_id, traveller_id) VALUES (?, ?, ?)').run(roomId, person.customer_id, person.traveller_id);
  return { success: true };
}
function unassign(roomId, { customer_id, traveller_id = null }) {
  const r = getDb().prepare('DELETE FROM room_assignments WHERE room_id = ? AND customer_id = ? AND ((? IS NULL AND traveller_id IS NULL) OR traveller_id = ?)').run(roomId, customer_id, traveller_id, traveller_id);
  if (!r.changes) throw new Error('That person is not in this room.');
  return { success: true };
}
function listRooms(type, groupId) {
  const db = getDb();
  group(db, type, groupId);
  const nameOf = new Map(people(type, groupId).map((p) => [key(p.customer_id, p.traveller_id), p.name]));
  return db.prepare('SELECT * FROM rooms WHERE group_type = ? AND group_id = ? ORDER BY hotel_name, room_no').all(type, groupId).map((r) => {
    const occ = db.prepare('SELECT customer_id, traveller_id FROM room_assignments WHERE room_id = ? ORDER BY id').all(r.id)
      .map((a) => ({ customer_id: a.customer_id, traveller_id: a.traveller_id, name: nameOf.get(key(a.customer_id, a.traveller_id)) || 'Unknown' }));
    return { ...r, occupants: occ, free: r.capacity - occ.length };
  });
}

// ---------------------------------------------------------------- manifest + profit
function groupBookingIds(type, groupId) {
  return getDb().prepare("SELECT id FROM bookings WHERE group_type = ? AND group_id = ?").all(type, groupId).map((b) => b.id);
}

/** Group profit: sales on the group's bookings minus supplier bills and expenses tied to them, plus a per-seat figure. */
function groupProfit(type, groupId) {
  const db = getDb();
  group(db, type, groupId);
  const ids = groupBookingIds(type, groupId);
  const base = profitService.getByBookings(ids);
  const g=GROUPS[type];
  const seats=db.prepare("SELECT COALESCE(SUM(number_of_passengers),0) AS n FROM bookings WHERE group_type=? AND group_id=? AND status<>'Cancelled'").get(type,groupId).n+
   db.prepare('SELECT COUNT(*) AS n FROM '+g.junction+' WHERE group_id=? AND booking_id IS NULL').get(groupId).n;
  return { ...base, bookings: ids.length, people: seats, profitPerPerson: seats ? Math.round((base.profit / seats) * 100) / 100 : 0 };
}

function buildManifestHtml(type, groupId) {
  const db = getDb();
  const g = group(db, type, groupId);
  const settings = settingsService.getAll();
  const list = people(type, groupId);
  const chk = new Map(checklist(type, groupId).rows.map((r) => [key(r.customer_id, r.traveller_id), r]));
  const flight = g.flight_id ? db.prepare('SELECT airline, flight_number, pnr, departure_airport, arrival_airport, departure_date, departure_time FROM flights WHERE id = ?').get(g.flight_id) : null;
  const alloc = flight ? new Map(require('./groupLinkService').flightAllocation(type, groupId).rows.map((r) => [key(r.customer_id, r.traveller_id), r.onFlight])) : null;
  const rows = list.map((p, i) => {
    const c = chk.get(key(p.customer_id, p.traveller_id));
    return `<tr><td>${i + 1}</td><td>${escapeHtml(p.name)}</td><td>${escapeHtml(p.passport_number || '—')}</td><td>${escapeHtml(String(p.passport_expiry_date || (c && c.passportExpiry) || '—').slice(0, 10))}</td>
      <td>${escapeHtml(p.phone || '—')}</td><td>${escapeHtml(p.rooms.map((r) => `${r.hotel_name} ${r.room_no}`).join('; ') || '—')}</td>${alloc ? `<td>${alloc.get(key(p.customer_id, p.traveller_id)) ? 'Yes' : 'NOT on flight'}</td>` : ''}<td>${c && c.complete ? 'OK' : escapeHtml(c ? [...c.missing, c.passportProblem && 'passport'].filter(Boolean).join(', ') : '')}</td></tr>`;
  }).join('');
  const body = `
    <p class="section-title">Group</p>
    ${kv([['Group', g.group_name], ['Type', type], ['Departure', g.departure_date && String(g.departure_date).slice(0, 10)], ['Return', g.return_date && String(g.return_date).slice(0, 10)],
      ['Group leader', [g.leader_name, g.leader_phone].filter(Boolean).join(' · ') || null], ['Passengers', String(list.length)],
      ['Flight', flight ? [flight.airline, flight.flight_number, flight.pnr && `PNR ${flight.pnr}`, `${flight.departure_airport || ''}-${flight.arrival_airport || ''}`, flight.departure_date].filter(Boolean).join(' ') : null]].filter(([, v]) => v))}
    <p class="section-title">Passenger List</p>
    <table style="width:100%;border-collapse:collapse;font-size:11.5px" border="1" cellpadding="4">
      <thead><tr style="background:#eef2f8"><th>#</th><th>Name</th><th>Passport</th><th>Expiry</th><th>Phone</th><th>Rooms</th>${flight ? '<th>On flight</th>' : ''}<th>Missing</th></tr></thead>
      <tbody>${rows || '<tr><td colspan="8">No passengers yet.</td></tr>'}</tbody>
    </table>`;
  return { html: shell(`Group Manifest - ${g.group_name}`, agencyBlockHtml(settings), body, 'Confidential - for operations use.'), suggestedName: `Manifest-${String(g.group_name).replace(/[^\w]+/g, '_')}.pdf` };
}

function buildRoomingListHtml(type, groupId) {
  const db = getDb();
  const g = group(db, type, groupId);
  const settings = settingsService.getAll();
  const rooms = listRooms(type, groupId);
  const rows = rooms.map((r) => `<tr><td>${escapeHtml(r.hotel_name)}${r.city ? ` (${escapeHtml(r.city)})` : ''}</td><td>${escapeHtml(r.room_no)}</td><td>${r.room_type} (${r.capacity})</td>
    <td>${escapeHtml(r.occupants.map((o) => o.name).join(', ') || '—')}</td><td>${r.free}</td></tr>`).join('');
  const body = `<p class="section-title">Rooming List - ${escapeHtml(g.group_name)}</p>
    <table style="width:100%;border-collapse:collapse;font-size:12px" border="1" cellpadding="5">
      <thead><tr style="background:#eef2f8"><th>Hotel</th><th>Room</th><th>Type</th><th>Guests</th><th>Free beds</th></tr></thead>
      <tbody>${rows || '<tr><td colspan="5">No rooms set up yet.</td></tr>'}</tbody></table>`;
  return { html: shell(`Rooming List - ${g.group_name}`, agencyBlockHtml(settings), body, 'Confidential - for operations use.'), suggestedName: `Rooming-${String(g.group_name).replace(/[^\w]+/g, '_')}.pdf` };
}

module.exports = {
  ROOM_CAPACITY, DOC_TYPES, DOC_STATUSES, REQUIRED_DOCS, people, setLeader, clearLeader,
  addDocument, updateDocument, removeDocument, listDocuments, checklist, expiringDocuments,
  createRoom, updateRoom, removeRoom, assign, unassign, listRooms, groupProfit, buildManifestHtml, buildRoomingListHtml
};
