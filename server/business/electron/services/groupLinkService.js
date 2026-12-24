const { getDb } = require('../../src/database/db');
const ops = require('./umrahOpsService');

/**
 * Links a group to the two things that used to be typed by hand:
 *  - visa roll-up: the group's visa status is worked out from its people's visa applications;
 *  - flight allocation: the group's flight and which of its people are actually on it.
 */
const PARENT = { Umrah: 'umrah_groups', Hajj: 'hajj_groups' };
const VISA_ORDER = ['Documents Pending', 'Ready to Apply', 'Applied', 'Processing', 'Approved']; // least -> most advanced

const key = (cid, tid) => `${cid}:${tid || 0}`;

function groupRow(db, type, id) {
  if (!PARENT[type]) throw new Error('Group type must be Umrah or Hajj.');
  const g = db.prepare(`SELECT * FROM ${PARENT[type]} WHERE id = ?`).get(id);
  if (!g) throw new Error(`${type} group not found.`);
  return g;
}

// ------------------------------------------------------------------ visa roll-up
/** Per person the most recent visa application, and the group's overall status (the group is only as far along as its slowest person). */
function visaRollup(type, groupId) {
  const db = getDb();
  groupRow(db, type, groupId);
  const people = ops.people(type, groupId);
  const apps = db.prepare('SELECT id, customer_id, traveller_id, status, country FROM visa_applications ORDER BY id').all();
  const latest = new Map();
  for (const a of apps) latest.set(key(a.customer_id, a.traveller_id), a); // later rows overwrite earlier ones
  const counts = {};
  const rows = people.map((p) => {
    const a = latest.get(key(p.customer_id, p.traveller_id));
    const status = a ? a.status : 'No application';
    counts[status] = (counts[status] || 0) + 1;
    return { customer_id: p.customer_id, traveller_id: p.traveller_id, name: p.name, status, country: a ? a.country : null, visa_id: a ? a.id : null };
  });
  let overall = null;
  if (rows.length) {
    if (counts.Rejected) overall = 'Rejected';
    else if (counts.Expired) overall = 'Expired';
    else {
      const rank = rows.map((r) => Math.max(VISA_ORDER.indexOf(r.status), 0)); // no application counts as "Documents Pending"
      overall = VISA_ORDER[Math.min(...rank)];
    }
  }
  return { total: rows.length, counts, overall, rows };
}

/** Writes the rolled-up status onto the group (only when it has people). */
function syncVisaStatus(type, groupId) {
  const db = getDb();
  const r = visaRollup(type, groupId);
  if (r.overall) db.prepare(`UPDATE ${PARENT[type]} SET visa_status = ? WHERE id = ?`).run(r.overall, groupId);
  return r;
}

/** Called after a visa application changes: refresh every group that application's person travels in. */
function refreshForVisa(app) {
  if (!app) return;
  const db = getDb();
  const seen = new Set();
  const rows = db.prepare("SELECT group_type, group_id FROM bookings WHERE group_id IS NOT NULL AND status != 'Cancelled' AND (customer_id = ? OR id = ?)").all(app.customer_id, app.booking_id || 0);
  const hand = [
    ...db.prepare('SELECT group_id FROM umrah_group_passengers WHERE customer_id = ?').all(app.customer_id).map((r) => ({ group_type: 'Umrah', group_id: r.group_id })),
    ...db.prepare('SELECT group_id FROM hajj_group_pilgrims WHERE customer_id = ?').all(app.customer_id).map((r) => ({ group_type: 'Hajj', group_id: r.group_id }))
  ];
  for (const g of [...rows, ...hand]) {
    const k = `${g.group_type}:${g.group_id}`;
    if (!PARENT[g.group_type] || seen.has(k)) continue;
    seen.add(k);
    try { syncVisaStatus(g.group_type, g.group_id); } catch (e) { /* a deleted group must not block a visa save */ }
  }
}

// ------------------------------------------------------------------ flight allocation
function onFlightSets(db, flightId) {
  const fl = db.prepare('SELECT id, booking_id FROM flights WHERE id = ?').get(flightId);
  const trav = new Set(db.prepare('SELECT traveller_id FROM flight_travellers WHERE flight_id = ?').all(flightId).map((r) => r.traveller_id));
  const cust = new Set(db.prepare('SELECT customer_id FROM flight_passengers WHERE flight_id = ?').all(flightId).map((r) => r.customer_id));
  // A flight created for one booking carries that booking's lead customer unless they were switched off.
  let leadOfBooking = null;
  if (fl && fl.booking_id) {
    const lead = db.prepare('SELECT on_flight FROM flight_lead_passengers WHERE flight_id = ?').get(flightId);
    if (!lead || lead.on_flight) leadOfBooking = db.prepare('SELECT customer_id FROM bookings WHERE id = ?').get(fl.booking_id);
  }
  if (leadOfBooking) cust.add(leadOfBooking.customer_id);
  return { trav, cust };
}

function flightAllocation(type, groupId) {
  const db = getDb();
  const g = groupRow(db, type, groupId);
  const flight = g.flight_id ? db.prepare('SELECT id, airline, flight_number, pnr, departure_airport, arrival_airport, departure_date FROM flights WHERE id = ?').get(g.flight_id) : null;
  const people = ops.people(type, groupId);
  if (!flight) return { flight: null, total: people.length, onFlight: 0, rows: people.map((p) => ({ customer_id: p.customer_id, traveller_id: p.traveller_id, name: p.name, onFlight: false })) };
  const { trav, cust } = onFlightSets(db, flight.id);
  const rows = people.map((p) => ({ customer_id: p.customer_id, traveller_id: p.traveller_id, name: p.name, onFlight: p.traveller_id ? trav.has(p.traveller_id) : cust.has(p.customer_id) }));
  return { flight, total: rows.length, onFlight: rows.filter((r) => r.onFlight).length, rows };
}

/** Sets the group's flight and puts everybody in the group on it (people already on it are skipped). */
function setFlight(type, groupId, flightId, { allocate = true } = {}) {
  const db = getDb();
  groupRow(db, type, groupId);
  const selected=db.prepare('SELECT status FROM flights WHERE id = ?').get(flightId);
  if(!selected||selected.status==='Cancelled')throw Error('Select an active flight.');
  let added = 0;
  db.transaction(() => {
    db.prepare(`UPDATE ${PARENT[type]} SET flight_id = ? WHERE id = ?`).run(flightId, groupId);
    if (allocate) {
      const { trav, cust } = onFlightSets(db, flightId);
      const addCust = db.prepare('INSERT OR IGNORE INTO flight_passengers (flight_id, customer_id) VALUES (?, ?)');
      const addTrav = db.prepare('INSERT OR IGNORE INTO flight_travellers (flight_id, traveller_id) VALUES (?, ?)');
      for (const p of ops.people(type, groupId)) {
        if (p.traveller_id) { if (!trav.has(p.traveller_id)) added += addTrav.run(flightId, p.traveller_id).changes; }
        else if (!cust.has(p.customer_id)) added += addCust.run(flightId, p.customer_id).changes;
      }
    }
  })();
  return { success: true, added, ...flightAllocation(type, groupId) };
}

function clearFlight(type, groupId) {
  const db = getDb();
  groupRow(db, type, groupId);
  db.prepare(`UPDATE ${PARENT[type]} SET flight_id = NULL WHERE id = ?`).run(groupId);
  return { success: true };
}

/** When a flight is deleted, no group may keep pointing at it (the column has no foreign key). */
function detachFlight(db, flightId) {
  for (const t of Object.values(PARENT)) db.prepare(`UPDATE ${t} SET flight_id = NULL WHERE flight_id = ?`).run(flightId);
}

module.exports = { visaRollup, syncVisaStatus, refreshForVisa, flightAllocation, setFlight, clearFlight, detachFlight };
