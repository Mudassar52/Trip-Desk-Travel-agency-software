/**
 * One passenger list per booking: the lead (booking holder, a customer record) + the NAMED travellers (booking_travellers), who carry passports, visas, flights and
 * rooms. The booking's number_of_passengers is the headcount the sale is for, and it can be higher than the people
 * named so far (5 sold, 3 named yet) - but it can never be LOWER than the people actually named, otherwise the group
 * seats and the invoice would under-count the family. So adding travellers raises the headcount when needed, and the
 * seats the booking holds in its group follow it. Group manifests count the lead. Removing a fully named group member releases their seat.
 */
const groupLink = require('./groupBookingLink');
const { passengersOf } = require('./bookingMembers');

function raiseToNamed(db, bookingId) {
  const row = db.prepare('SELECT b.group_id,b.number_of_passengers AS n FROM bookings b WHERE b.id = ?').get(bookingId);
  if (!row) return;
  // the named people = the other travellers + the lead when they travel (entered as a traveller); never the holder twice
  const named = row.group_id?1+require('./bookingMembers').travellersOf(db, bookingId).length:passengersOf(db, bookingId).length;
  if (named > (row.n || 0)) {
    db.prepare(`UPDATE bookings SET number_of_passengers = ?, updated_at = datetime('now') WHERE id = ?`).run(named, bookingId);
    groupLink.sync(db, bookingId);
  }
}

module.exports = { raiseToNamed };
