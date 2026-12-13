/**
 * Reuse of prepared statements. better-sqlite3's prepare() parses and plans the SQL every call; code that prepares inside a loop
 * (one dossier per customer, one section per booking) was spending ~40% of a Customer Report in prepare() alone.
 *
 * ONLY for call sites that use plain .get() / .all() / .run(): a prepared statement object carries state (pluck(), raw(), expand(),
 * bind(), an active iterate()), so a cached one must never be handed to code that sets or depends on those. The services that use
 * this (see grep for stmtCache) contain none of them. Cache is per database connection, so a restore (new connection) starts clean.
 */
const cache = new WeakMap();
const MAX_PER_DB = 400;

function prep(db, sql) {
  let m = cache.get(db);
  if (!m) { m = new Map(); cache.set(db, m); }
  let s = m.get(sql);
  if (!s) {
    s = db.prepare(sql);
    if (m.size >= MAX_PER_DB) m.clear();
    m.set(sql, s);
  }
  return s;
}

module.exports = { prep };
