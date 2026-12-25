/**
 * Links a booking to an Umrah or Hajj group departure.
 *
 * Before this, a group's passenger list and the bookings were two unrelated things: sell 40 Umrah bookings and the
 * group still showed nobody. Now a booking carries (group_type, group_id) and this module keeps ONE row per booking
 * in the group's passenger table, taking as many seats as the booking has passengers:
 *
 *   - saving a booking with a group reserves its seats (Hajj groups with a seat limit refuse when full);
 *   - changing the passenger count or the group moves / resizes the seats;
 *   - cancelling the booking releases the seats (the link stays, so reinstating it takes them again);
 *   - a seat that was typed into the group by hand for the same customer is adopted rather than duplicated.
 *
 * Everything runs inside the caller's transaction, so a refused reservation rolls the booking save back too.
 */
const GROUPS = {
  Umrah: { junction: 'umrah_group_passengers', parent: 'umrah_groups', countColumn: 'total_passengers', label: 'Umrah group', fk: 'group_id' },
  Hajj: { junction: 'hajj_group_pilgrims', parent: 'hajj_groups', countColumn: 'total_pilgrims', label: 'Hajj group', fk: 'group_id' },
  // A tour counts what is LEFT: available_seats = total_seats - seats taken (a tour with no seat limit, total_seats 0, is left alone).
  Tour: { junction: 'tour_passengers', parent: 'tours', countColumn: 'available_seats', label: 'Tour', fk: 'tour_id', remaining: true }
};

function syncCount(db, type, groupId) {
  const g = GROUPS[type];
  const n = db.prepare(`SELECT COALESCE(SUM(seats), 0) AS s FROM ${g.junction} WHERE ${g.fk} = ?`).get(groupId).s;
  if (g.remaining) {
    const t = db.prepare(`SELECT total_seats FROM ${g.parent} WHERE id = ?`).get(groupId);
    if (t && (t.total_seats || 0) > 0) db.prepare(`UPDATE ${g.parent} SET ${g.countColumn} = ? WHERE id = ?`).run(Math.max(t.total_seats - n, 0), groupId);
    return;
  }
  db.prepare(`UPDATE ${g.parent} SET ${g.countColumn} = ? WHERE id = ?`).run(n, groupId);
}

/** Throws a clear error for an unknown group type or a group that does not exist. */
function assertGroup(db, type, groupId) {
  if (!type && !groupId) return;
  if (!GROUPS[type]) throw new Error('Group type must be Umrah, Hajj or Tour.');
  if (!Number.isInteger(Number(groupId)) || Number(groupId) <= 0) throw new Error('Select a group.');
  if (!db.prepare(`SELECT id FROM ${GROUPS[type].parent} WHERE id = ?`).get(groupId)) throw new Error(`${GROUPS[type].label} not found.`);
}

/** Re-aligns the group rows with the booking's current group, passenger count and status. */
function sync(db, bookingId) {
  const b = db.prepare(
    'SELECT id, booking_code, customer_id, group_type, group_id, number_of_passengers, lap_infants, status, party_ref, departure_date, return_date FROM bookings WHERE id = ?'
  ).get(bookingId);
  if (!b) return;

  const touched = new Set(); // "Type:groupId" pairs whose headcount must be recomputed
  const wanted = b.group_type && b.group_id && b.status !== 'Cancelled' ? { type: b.group_type, id: Number(b.group_id) } : null;
  if (wanted) assertGroup(db, wanted.type, wanted.id);
  const seats = Number(b.number_of_passengers)-b.lap_infants;
  if(seats<0)throw Error('Passenger count is below the infant count.');
  if(wanted){
    db.prepare('SELECT id FROM customers WHERE id=? FOR UPDATE').get(b.customer_id);
    db.prepare('SELECT id FROM '+GROUPS[wanted.type].parent+' WHERE id=? FOR UPDATE').get(wanted.id);
    if(db.prepare("SELECT action FROM departure_events WHERE group_type=? AND group_id=? AND action IN ('Close','Reopen') ORDER BY id DESC LIMIT 1").get(wanted.type,wanted.id)?.action==='Close')
      throw Error('This group is closed. Reopen in Passenger desk before updating bookings.');
    if(db.prepare(`SELECT id FROM bookings WHERE id<>? AND customer_id=? AND status<>'Cancelled'
      AND group_id IS NOT NULL AND (party_ref IS NOT NULL OR ?::text IS NOT NULL)
      AND ((group_id=? AND group_type=?) OR (departure_date<=? AND return_date>=?)) LIMIT 1`)
      .get(bookingId,b.customer_id,b.party_ref,wanted.id,wanted.type,b.return_date,b.departure_date))
      throw Error('Passenger already booked in this group or on overlapping dates.');
  }

  // Drop this booking's rows everywhere except the one it should have.
  for (const [type, g] of Object.entries(GROUPS)) {
    const rows = db.prepare(`SELECT id, ${g.fk} AS gid FROM ${g.junction} WHERE booking_id = ?`).all(bookingId);
    for (const r of rows) {
      const keep = wanted && wanted.type === type && wanted.id === r.gid;
      if (!keep) {
        db.prepare(`DELETE FROM ${g.junction} WHERE id = ?`).run(r.id);
        require('./departureDesk').releaseRooms(db,type,r.gid);
        touched.add(`${type}:${r.gid}`);
      }
    }
  }

  if (wanted) {
    const g = GROUPS[wanted.type];
    const own = db.prepare(`SELECT id FROM ${g.junction} WHERE ${g.fk} = ? AND booking_id = ?`).get(wanted.id, bookingId);
    const manual = own ? null : db.prepare(`SELECT id FROM ${g.junction} WHERE ${g.fk} = ? AND customer_id = ? AND booking_id IS NULL`).get(wanted.id, b.customer_id);

    // Seat limit (Umrah and Hajj groups and Tours; 0 = no limit set): everyone else's seats + this booking's must fit.
    if (wanted.type === 'Umrah' || wanted.type === 'Hajj' || wanted.type === 'Tour') {
      const grp = db.prepare(`SELECT total_seats FROM ${g.parent} WHERE id = ?`).get(wanted.id);
      if (grp && grp.total_seats > 0) {
        const others = db.prepare(`SELECT COALESCE(SUM(seats), 0) AS s FROM ${g.junction} WHERE ${g.fk} = ? AND id <> ?`).get(wanted.id, (own || manual || { id: 0 }).id).s;
        const left = grp.total_seats - others;
        const what = wanted.type === 'Tour' ? 'tour' : wanted.type === 'Umrah' ? 'Umrah group' : 'Hajj group';
        if (seats > left) throw new Error(left > 0 ? `Only ${left} seat(s) left in this ${what}, but the booking has ${seats} passenger(s).` : `No seats left in this ${what}.`);
      }
    }

    if (own) db.prepare(`UPDATE ${g.junction} SET seats = ?, customer_id = ? WHERE id = ?`).run(seats, b.customer_id, own.id);
    else if (manual) db.prepare(`UPDATE ${g.junction} SET booking_id = ?, seats = ? WHERE id = ?`).run(bookingId, seats, manual.id);
    else {
      db.prepare(`INSERT INTO ${g.junction} (${g.fk}, customer_id, notes, booking_id, seats) VALUES (?, ?, ?, ?, ?)`)
        .run(wanted.id, b.customer_id, `From booking ${b.booking_code}`, bookingId, seats);
    }
    touched.add(`${wanted.type}:${wanted.id}`);
  }

  for (const key of touched) {
    const [type, id] = key.split(':');
    syncCount(db, type, Number(id));
  }
}

/** Frees every seat a booking holds (used when the booking is deleted). */
function release(db, bookingId) {
  const touched = [];
  for (const [type, g] of Object.entries(GROUPS)) {
    for (const r of db.prepare(`SELECT id, ${g.fk} AS gid FROM ${g.junction} WHERE booking_id = ?`).all(bookingId)) {
      db.prepare(`DELETE FROM ${g.junction} WHERE id = ?`).run(r.id);
      require('./departureDesk').releaseRooms(db,type,r.gid,bookingId);
      touched.push([type, r.gid]);
    }
  }
  for (const [type, id] of touched) syncCount(db, type, id);
}

/** Bookings that still point at this group (cancelled ones do not hold seats, but are still history). */
function bookingsInGroup(db, type, groupId) {
  return db.prepare('SELECT id, booking_code, status FROM bookings WHERE group_type = ? AND group_id = ? ORDER BY id').all(type, groupId);
}

function checkCapacity(db,type,id,total){
  const g=GROUPS[type];
  if(!(Number(total)>0))return;
  const taken=db.prepare(`SELECT COALESCE(SUM(seats),0) AS n FROM ${g.junction} WHERE ${g.fk}=?`).get(id).n;
  if(Number(total)<taken)throw Error(`Already reserved ${taken} seats. Move bookings before lowering capacity.`);
}
module.exports = { checkCapacity, GROUPS, assertGroup, sync, release, bookingsInGroup, syncCount };
