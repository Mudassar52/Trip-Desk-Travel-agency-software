const { applyBatch } = require('./syncCore');
const policy = require('./syncPolicy');

/**
 * Sync endpoints' logic: authorisation and column filtering around the store-independent rules in syncCore.js.
 * The device recorded as the origin of a change is the one in the verified session, never one the client claims.
 */
class SyncError extends Error { constructor(message, status = 400) { super(message); this.status = status; this.code = 'VALIDATION'; } }
const MAX_OPS = 500; const MAX_PAGE = 500;

function createSyncService({ store, auth }) {
  /** Cost / profit / supplier fields this person cannot see are dropped from what they send, so they can never be written through sync. */
  const low = (v) => (typeof v === 'string' ? v.toLowerCase() : v);
  function cleanOp(p, op) {
    if (op && typeof op === 'object') op = { ...op, op_id: low(op.op_id), sync_id: low(op.sync_id), ...(op.payload && op.payload.fk && typeof op.payload.fk === 'object' ? { payload: { ...op.payload, fk: Object.fromEntries(Object.entries(op.payload.fk).map(([k, v]) => [k, low(v)])) } } : {}) };
    if (!op || typeof op !== 'object' || !op.payload || typeof op.payload !== 'object') return op;
    const payload = { ...op.payload, cols: policy.stripColumns(auth, p, op.payload.cols), fk: policy.stripFk(auth, p, op.payload.fk) };
    const allowed = new Set([...Object.keys(payload.cols || {}), ...Object.keys(payload.fk || {})]);
    return { ...op, payload, ...(Array.isArray(op.changed) ? { changed: op.changed.filter((f) => allowed.has(f)) } : {}) };
  }

  async function push(principal, body, { beforeCommit = null } = {}) {
    const ops = body && body.ops;
    if (!Array.isArray(ops) || ops.length === 0) throw new SyncError('ops must be a non-empty list.');
    if (ops.length > MAX_OPS) throw new SyncError(`At most ${MAX_OPS} operations per request.`);
    const cleaned = ops.map((o) => cleanOp(principal, o));
    // an update whose every field was something this person may not see changes nothing
    const ctx = { access: { canWrite: (tbl, op) => policy.canWrite(auth, principal, tbl, op) }, deviceId: principal.deviceId, userId: principal.userId };
    const res = await applyBatch(store, cleaned, ctx, { beforeCommit });
    res.results = res.results.map((r, i) => (r.status === 'applied' && cleaned[i].op === 'update' && (cleaned[i].changed || []).length === 0 ? { ...r, note: 'no visible fields changed' } : r));
    return res;
  }

  /** The synced tables this person may read right now. */
  const visibleTables = (principal) => Object.keys(policy.TABLES).filter((t) => policy.canView(auth, principal, t));

  async function pull(principal, body) {
    const since = Number.isInteger(body && body.since) && body.since >= 0 ? body.since : 0;
    const limit = Math.min(MAX_PAGE, Number.isInteger(body && body.limit) && body.limit > 0 ? body.limit : 200);
    const visible = visibleTables(principal);
    // `tables` asks for the history of just those tables (used to catch up after the person was given access to a new module)
    const only = Array.isArray(body && body.tables) ? body.tables.filter((t) => visible.includes(t)) : null;
    const page = only && only.length === 0 ? [] : await store.listChanges(since, limit, only);
    const changes = []; let scanned = since;
    for (const c of page) {
      scanned = c.seq;                                                                       // the cursor passes changes this person may not see
      if (!visible.includes(c.tbl)) continue;
      changes.push({ seq: c.seq, tbl: c.tbl, sync_id: c.sync_id, op: c.op, rev: c.rev, origin: c.origin,
        ...(c.cols ? { cols: policy.stripColumns(auth, principal, c.cols) } : {}), ...(c.fk ? { fk: policy.stripFk(auth, principal, c.fk) } : {}), ...(c.deltas ? { deltas: c.deltas } : {}) });
    }
    return { changes, seq: scanned, hasMore: page.length === limit, visible };
  }
  return { push, pull };
}
module.exports = { createSyncService, SyncError, MAX_OPS, MAX_PAGE };
