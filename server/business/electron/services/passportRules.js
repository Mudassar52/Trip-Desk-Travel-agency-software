/**
 * Passport rules shared by Customers and Travellers (Travel Operations: family flow).
 *
 *  1. One passport number belongs to one person. A number typed again for someone else is refused with the name of the
 *     person who already has it. Blank numbers are never compared. Spaces, dashes and letter case are ignored
 *     ("ab 123-4" is "AB1234").
 *     A customer and the traveller record that stands for that SAME customer (traveller.customer_id = customer.id, e.g. the
 *     "Self" row) legitimately carry the same number, so that pairing is allowed.
 *  2. A traveller's passport must not expire before the booking departs (blocks). If it expires within the required
 *     months after departure it only warns (never blocks).
 *
 * Old data is never touched: a duplicate that already exists does not stop anybody editing other fields, because the
 * check only runs when the passport number is being created or changed.
 */
const { getDb } = require('../../src/database/db');

const norm = (v) => String(v == null ? '' : v).toUpperCase().replace(/[\s\-]+/g, '');

const NORM_SQL = (col) => `UPPER(regexp_replace(COALESCE(${col}, ''), '[[:space:]-]+', '', 'g'))`;

/**
 * Throws when `passportNumber` already belongs to somebody else.
 * kind: 'customer' | 'traveller'; selfId: the record being saved (null on create);
 * ownerCustomerId: for a traveller, the customer it belongs to (that customer may share the number).
 * previous: the stored passport number of the record being edited (the check is skipped when it is unchanged).
 */
function assertPassportFree(passportNumber, { kind, selfId = null, ownerCustomerId = null, previous = undefined, asSelf = false, fullName = '' } = {}) {
  const n = norm(passportNumber);
  if (!n) return;
  if (previous !== undefined && norm(previous) === n) return;
  const db = getDb();
  const label = String(passportNumber).trim();
  const sameName = (a, b) => String(a || '').trim().toLowerCase() === String(b || '').trim().toLowerCase();

  const tr = db.prepare(`SELECT id, full_name, customer_id, relationship FROM travellers WHERE ${NORM_SQL('passport_number')} = ? ORDER BY id`).all(n);
  for (const t of tr) {
    if (kind === 'traveller' && t.id === selfId) continue;
    // the customer's own traveller record ("Self", or the same name) is the same person
    if (kind === 'customer' && t.customer_id && t.customer_id === selfId && (String(t.relationship || '').toLowerCase() === 'self' || sameName(t.full_name, fullName))) continue;
    throw new Error(`Passport number ${label} already belongs to ${t.full_name} (traveller). The same passport cannot be saved twice.`);
  }
  const cu = db.prepare(`SELECT id, full_name FROM customers WHERE ${NORM_SQL('passport_number')} = ? ORDER BY id`).all(n);
  for (const c of cu) {
    if (kind === 'customer' && c.id === selfId) continue;
    if (kind === 'traveller' && ownerCustomerId && c.id === Number(ownerCustomerId) && (asSelf || sameName(c.full_name, fullName))) continue; // the traveller IS this customer
    throw new Error(`Passport number ${label} already belongs to ${c.full_name} (customer). The same passport cannot be saved twice.`);
  }
}

function addMonthsIso(isoDate, months) {
  const d = new Date(`${String(isoDate).slice(0, 10)}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) return null;
  d.setUTCMonth(d.getUTCMonth() + months);
  return d.toISOString().slice(0, 10);
}

/**
 * How a passport expiry sits against a departure date.
 * Returns { level: 'ok' | 'warn' | 'block' | 'unknown', message }.
 *   block  - expires before the departure date
 *   warn   - valid at departure but less than `months` (default 6) left
 */
function expiryAgainstDeparture(expiryDate, departureDate, months = 6) {
  if (!expiryDate || !departureDate) return { level: 'unknown', message: '' };
  const exp = String(expiryDate).slice(0, 10);
  const dep = String(departureDate).slice(0, 10);
  if (exp < dep) return { level: 'block', message: `passport expires on ${exp}, before the departure date ${dep}` };
  const need = addMonthsIso(dep, months);
  if (need && exp < need) return { level: 'warn', message: `passport expires on ${exp}, less than ${months} months after departure (${dep}); many countries refuse entry` };
  return { level: 'ok', message: '' };
}

function alreadyRegistered(number) {
  if (typeof number !== 'string' || !/^[A-Z0-9]{5,15}$/.test(norm(number))) throw Error('Check the passport number.');
  const db = getDb();
  return ['customers','travellers'].some(table => !!db.prepare(
    `SELECT 1 AS found FROM ${table} WHERE ${NORM_SQL('passport_number')} = ? LIMIT 1`
  ).get(norm(number)));
}
module.exports = { alreadyRegistered, assertPassportFree, expiryAgainstDeparture, norm, addMonthsIso, NORM_SQL };
