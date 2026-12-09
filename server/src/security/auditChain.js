const crypto = require('crypto');

/**
 * Tamper-evident audit log: every entry stores the hash of the previous entry, so editing, deleting or re-ordering any
 * entry breaks every hash after it (the database also refuses UPDATE / DELETE on the table - see migration 001).
 */
const GENESIS = '0'.repeat(64);
// Deep, key-sorted JSON: PostgreSQL jsonb does not keep key order, so the hash must not depend on it at any depth.
function canonical(v) {
  if (v === undefined) return 'null';
  if (v === null || typeof v !== 'object') return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(',')}}`;
}
const entryHash = (prevHash, e) => crypto.createHash('sha256').update(prevHash + canonical({ at: e.at, actor_id: e.actor_id ?? null, action: e.action, entity: e.entity ?? null, entity_id: e.entity_id ?? null, detail: e.detail ?? null })).digest('hex');
function verifyChain(entries) {
  let prev = GENESIS;
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    if (e.prev_hash !== prev || e.hash !== entryHash(prev, e)) return { ok: false, brokenAt: e.seq ?? i };
    prev = e.hash;
  }
  return { ok: true };
}
module.exports = { GENESIS, entryHash, verifyChain };
