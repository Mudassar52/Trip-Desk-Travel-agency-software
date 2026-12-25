const { getDb } = require('../../src/database/db');

/**
 * Manages a junction table linking a group/tour to customers, and keeps a
 * headcount column on the parent table in sync automatically - so the
 * dashboard and list views never show a stale passenger count.
 *
 * @param {string} junctionTable  e.g. 'umrah_group_passengers'
 * @param {string} groupColumn    e.g. 'group_id'
 * @param {string} parentTable    e.g. 'umrah_groups'
 * @param {string} countColumn    e.g. 'total_passengers'
 */
function makeMembershipService(junctionTable, groupColumn, parentTable, countColumn, options = {}) {
  // Group tables (Umrah / Hajj) can hold one row per BOOKING that takes several seats; the headcount is then the sum
  // of seats. Every other junction table keeps counting rows.
  const seatAware = !!options.seatAware;
  function syncCount(db, groupId) {
    const count = db.prepare(`SELECT ${seatAware ? 'COALESCE(SUM(seats), 0)' : 'COUNT(*)'} AS c FROM ${junctionTable} WHERE ${groupColumn} = ?`).get(groupId).c;
    db.prepare(`UPDATE ${parentTable} SET ${countColumn} = ? WHERE id = ?`).run(count, groupId);
  }

  function list(groupId) {
    const db = getDb();
    const extra = seatAware ? `, jt.seats, jt.booking_id, b.booking_code, b.status AS booking_status,
      (SELECT string_agg(t.full_name, ', ' ORDER BY t.id) FROM booking_travellers bt JOIN travellers t ON t.id = bt.traveller_id WHERE bt.booking_id = jt.booking_id AND lower(COALESCE(t.relationship, '')) <> 'self') AS family_names` : '';
    const join = seatAware ? 'LEFT JOIN bookings b ON b.id = jt.booking_id' : '';
    return db
      .prepare(
        `SELECT jt.id AS membership_id, jt.notes, c.id AS customer_id, c.full_name, c.phone, c.passport_number${extra}
         FROM ${junctionTable} jt
         JOIN customers c ON c.id = jt.customer_id
         ${join}
         WHERE jt.${groupColumn} = ?
         ORDER BY jt.created_at ASC, jt.id ASC`
      )
      .all(groupId);
  }

  function add(groupId, customerId, notes) {
    const db = getDb();
    const existing = db
      .prepare(`SELECT id FROM ${junctionTable} WHERE ${groupColumn} = ? AND customer_id = ?`)
      .get(groupId, customerId);
    if (existing) throw new Error('This customer is already in the group.');

    db.prepare(`INSERT INTO ${junctionTable} (${groupColumn}, customer_id, notes) VALUES (?, ?, ?)`)
      .run(groupId, customerId, notes || null);
    syncCount(db, groupId);
    return { success: true };
  }

  function remove(membershipId, groupId) {
    const db = getDb();
    if (seatAware) {
      const row = db.prepare(`SELECT jt.booking_id, b.booking_code FROM ${junctionTable} jt LEFT JOIN bookings b ON b.id = jt.booking_id WHERE jt.id = ?`).get(membershipId);
      if (row && row.booking_id) {
        throw new Error(`This seat comes from booking ${row.booking_code}. Change or cancel that booking's group instead of removing it here.`);
      }
    }
    const result=db.prepare(`DELETE FROM ${junctionTable} WHERE id = ? AND ${groupColumn} = ?`).run(membershipId,groupId);
    if(!result.changes)throw Error('Member is not in this group.');
    if(['umrah_groups','hajj_groups'].includes(parentTable))
      require('./departureDesk').releaseRooms(db,parentTable==='umrah_groups'?'Umrah':'Hajj',groupId);
    syncCount(db, groupId);
    return { success: true };
  }

  return { list, add, remove };
}

module.exports = { makeMembershipService };
