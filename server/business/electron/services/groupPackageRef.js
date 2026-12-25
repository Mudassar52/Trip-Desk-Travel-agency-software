const { getDb } = require('../../src/database/db');

/**
 * A group's package_id points at the legacy umrah_packages / hajj_packages table (the central Package catalogue mirrors
 * into it - see packageService.syncLegacyMirror). The forms send '' or 0 for "no package", and a real foreign key rejects
 * both with the unreadable "FOREIGN KEY constraint failed". This turns them into NULL, and gives a readable message when
 * the chosen package does not exist in the right table (e.g. a Hajj package picked for an Umrah group).
 * Only touches payload.package_id when the caller actually sent it, so partial updates keep working.
 */
function normalizePackageRef(payload, table, label) {
  if (!Object.prototype.hasOwnProperty.call(payload, 'package_id')) return;
  const raw = payload.package_id;
  if (raw === '' || raw === null || raw === undefined || Number(raw) === 0) { payload.package_id = null; return; }
  const id = Number(raw);
  if (!Number.isInteger(id) || id < 0) throw new Error('Select a valid package, or leave it as "None".');
  if (!getDb().prepare(`SELECT id FROM ${table} WHERE id = ?`).get(id)) {
    throw new Error(`That package is not in the ${label} package list. Create it under ${label} > Packages first, or choose "None".`);
  }
  payload.package_id = id;
}

module.exports = { normalizePackageRef };
