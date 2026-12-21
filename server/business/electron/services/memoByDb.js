/**
 * Result cache for PURE-READ aggregate functions (dashboard totals, profit, financial statements) that scan whole tables.
 *
 * A cached result is only reused when ALL of these still match, so it can never be stale:
 *   - the database connection is the same object (a restore / reopen starts with an empty cache),
 *   - SQLite's total_changes() is unchanged (it counts every row this connection has written, so ANY write anywhere in the
 *     app - a payment, an invoice edit, a setting - invalidates every entry),
 *   - the calendar day is unchanged (several of these use date('now')),
 *   - the arguments are identical.
 * Results are deep-cloned in and out, so a caller that mutates what it receives cannot corrupt the cache.
 * Only wrap functions that do not write to the database and do not depend on anything but the database, the date and their arguments.
 */
const { getDb } = require('../../src/database/db');

const MAX_ENTRIES = 40;
let cacheDb = null;
const cache = new Map();

function stateKey(db) {
  const d = new Date();
  const local = `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
  return `${db.prepare('SELECT total_changes() AS c').get().c}|${d.toISOString().slice(0, 10)}|${local}`;
}

function memoize(name, fn) {
  const wrapped = function (...args) {
    const db = getDb();
    if (db !== cacheDb) { cache.clear(); cacheDb = db; }
    let argKey;
    try { argKey = JSON.stringify(args); } catch (_) { return fn.apply(this, args); }
    const key = `${name}|${argKey}`;
    const state = stateKey(db);
    const hit = cache.get(key);
    if (hit && hit.state === state) return structuredClone(hit.value);
    const value = fn.apply(this, args);
    // Re-read the state AFTER computing: if the function itself caused a write, do not cache a result tied to the old state.
    if (stateKey(db) === state) {
      if (cache.size >= MAX_ENTRIES) cache.delete(cache.keys().next().value);
      cache.set(key, { state, value: structuredClone(value) });
    }
    return value;
  };
  wrapped.__memoized = true;
  return wrapped;
}

function memoizeExports(prefix, moduleExports, names) {
  for (const n of names) if (typeof moduleExports[n] === 'function') moduleExports[n] = memoize(`${prefix}.${n}`, moduleExports[n]);
  return moduleExports;
}

function clear() { cache.clear(); }

module.exports = { memoize, memoizeExports, clear };
