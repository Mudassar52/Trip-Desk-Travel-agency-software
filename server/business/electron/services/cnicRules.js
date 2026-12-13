/**
 * CNIC rules for Customers: one CNIC belongs to one person. Dashes and spaces are ignored (35202-1234567-1 is
 * 3520212345671). A blank CNIC is never compared. Like the passport rule, this only runs when the CNIC is being created
 * or changed, so an old duplicate that already exists never stops anyone editing other fields of that customer.
 * A new or changed CNIC must have 13 digits (the Pakistani format).
 */
const { getDb } = require('../../src/database/db');

const norm = (v) => String(v == null ? '' : v).replace(/[\s\-]+/g, '');
const NORM_SQL = (col) => `REPLACE(REPLACE(TRIM(COALESCE(${col}, '')), ' ', ''), '-', '')`;

function assertCnicFree(cnic, { selfId = null, previous = undefined } = {}) {
  const n = norm(cnic);
  if (!n) return;
  if (previous !== undefined && norm(previous) === n) return;
  if (!/^\d{13}$/.test(n)) throw new Error('CNIC must be 13 digits, for example 35202-1234567-1.');
  const hit = getDb().prepare(`SELECT id, full_name FROM customers WHERE ${NORM_SQL('cnic')} = ? AND id <> ? ORDER BY id LIMIT 1`).get(n, selfId == null ? 0 : Number(selfId));
  if (hit) throw new Error(`CNIC ${String(cnic).trim()} already belongs to ${hit.full_name} (customer). The same CNIC cannot be saved twice.`);
}

/** Pairs of customers that already share a CNIC (old data) - shown so staff can clean them up; nothing is changed. */
function findExistingDuplicates() {
  const rows = getDb().prepare(`SELECT ${NORM_SQL('cnic')} AS n, id, full_name FROM customers WHERE ${NORM_SQL('cnic')} <> '' ORDER BY n, id`).all();
  const groups = new Map();
  for (const r of rows) { if (!groups.has(r.n)) groups.set(r.n, []); groups.get(r.n).push({ id: r.id, full_name: r.full_name }); }
  return [...groups.entries()].filter(([, v]) => v.length > 1).map(([cnic, customers]) => ({ cnic, customers }));
}

module.exports = { assertCnicFree, findExistingDuplicates, norm };
