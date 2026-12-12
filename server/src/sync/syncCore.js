const { isFinancial, knows } = require('./syncPolicy');

/**
 * The server-side sync rules, written once against a transaction object `tx` so the in-memory store (tests) and PostgreSQL run the SAME code.
 * This is the production version of electron/services/sync/syncReferenceServer.js (the executable spec used by the desktop tests).
 *
 *  - idempotency: an op id that was already committed is answered "duplicate" with its original result - never applied twice;
 *  - revisions:   every committed change bumps the row's rev and gets a global, increasing feed seq;
 *  - atomic:      one batch commits entirely or not at all (the store's transaction);
 *  - merge:       an update based on an old rev is merged field by field when it touches different fields than what changed since, else CONFLICT;
 *  - counters:    'inc' adds signed deltas - they commute, so no conflict is possible;
 *  - financial:   append-only tables accept inserts only;
 *  - validation:  shape, sizes and business rules are checked here, never trusted from the client.
 *
 * tx: { getRow(tbl,id), putRow(tbl,id,row), fieldsSince(tbl,id,rev), appendChange(change)->seq, getDone(opId), setDone(opId,result) }
 */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const KEY = /^[a-z_][a-z0-9_]{0,62}$/;
const round2 = (n) => Math.round(n * 100) / 100;
const reject = (op, error) => ({ op_id: op.op_id, status: 'rejected', error });

function validCols(c) {
  if (!c || typeof c !== 'object' || Array.isArray(c)) return false;
  const keys = Object.keys(c);
  if (keys.length > 200) return false;
  return keys.every((k) => KEY.test(k) && (c[k] === null || ['number', 'boolean'].includes(typeof c[k]) ? (typeof c[k] !== 'number' || Number.isFinite(c[k])) : (typeof c[k] === 'string' && c[k].length <= 20000)));
}

/** Shape and size checks. Returns an error message or null. */
function validateShape(op) {
  if (!op || typeof op !== 'object') return 'Malformed operation.';
  if (!UUID.test(String(op.op_id))) return 'Invalid operation id.';
  if (!UUID.test(String(op.sync_id))) return 'Invalid record id.';
  if (!['insert', 'update', 'delete', 'inc'].includes(op.op)) return 'Unknown operation.';
  if (!knows(op.tbl)) return 'Unknown table.';
  if (op.op === 'insert' || op.op === 'update') {
    if (!op.payload || !validCols(op.payload.cols) || !validCols(op.payload.fk || {})) return 'Invalid record data.';
    if (Object.values(op.payload.fk || {}).some((v) => v !== null && !UUID.test(String(v)))) return 'Invalid reference.';
  }
  if (op.op === 'update' && (!Array.isArray(op.changed) || op.changed.length > 200 || !op.changed.every((f) => KEY.test(String(f))))) return 'Invalid change list.';
  if (op.op === 'inc') {
    const d = op.deltas;
    if (!d || typeof d !== 'object' || Array.isArray(d) || !Object.keys(d).length) return 'Invalid amounts.';
    for (const [k, v] of Object.entries(d)) if (!KEY.test(k) || typeof v !== 'number' || !Number.isFinite(v) || Math.abs(v) > 1e12) return `Invalid amount for ${k}.`;
  }
  if (!Number.isInteger(op.base_rev ?? 0) || (op.base_rev ?? 0) < 0) return 'Invalid revision.';
  return null;
}

async function businessRules(tx, op) {
  const c = op.payload && op.payload.cols;
  if (op.tbl === 'payments' && op.op === 'insert') {
    if (!(Number(c.amount) > 0)) return 'Payment amount must be greater than zero.';
    const cust = op.payload.fk && op.payload.fk.customer_id;
    if (!cust) return 'A payment needs a customer.';
    const row = await tx.getRow('customers', cust);
    if (!row || row.deleted) return 'Unknown customer.';
  }
  if (op.tbl === 'customers' && op.op !== 'delete' && op.op !== 'inc' && op.payload && 'full_name' in c && !String(c.full_name || '').trim()) return 'A customer needs a name.';
  if (op.tbl === 'ledger_entries' && op.op === 'insert' && (Number(c.debit || 0) < 0 || Number(c.credit || 0) < 0)) return 'Ledger amounts cannot be negative.';
  return null;
}

/** Applies one op inside `tx`. `access` = { canWrite(tbl, op) } for the person pushing; `deviceId`/`userId` are from the verified session. */
async function applyOp(tx, raw, { access, deviceId, userId }) {
  const done = await tx.getDone(raw && raw.op_id);
  if (done) return { ...done, status: 'duplicate' };
  const bad = validateShape(raw);
  if (bad) return { op_id: raw && raw.op_id, status: 'rejected', error: bad };
  const op = raw;
  if (isFinancial(op.tbl) && op.op !== 'insert') return reject(op, 'Financial records are never edited or deleted - use a reversal / void.');
  if (!access.canWrite(op.tbl, op.op)) return reject(op, 'You do not have permission for this change.');
  const why = await businessRules(tx, op);
  if (why) return reject(op, why);

  const cur = await tx.getRow(op.tbl, op.sync_id);
  const emit = async (row, change) => { const seq = await tx.appendChange({ tbl: op.tbl, sync_id: op.sync_id, rev: row.rev, origin: deviceId, user_id: userId, ...change }); await tx.putRow(op.tbl, op.sync_id, row); return seq; };
  const ok = (rev, extra = {}) => ({ op_id: op.op_id, status: 'applied', rev, ...extra });

  if (op.op === 'insert') {
    if (cur && !cur.deleted) return ok(cur.rev, { note: 'already exists' });                   // same row re-sent under a new op id: no second copy
    const rev = cur ? cur.rev + 1 : 1;
    const row = { rev, cols: { ...op.payload.cols }, fk: { ...(op.payload.fk || {}) }, deleted: false };
    await emit(row, { op: cur ? 'update' : 'insert', cols: row.cols, fk: row.fk, fields: Object.keys(row.cols) });   // a revival is announced as an update (the row existed before)
    return ok(rev);
  }
  if (!cur || cur.deleted) return { op_id: op.op_id, status: 'conflict', kind: 'deleted_elsewhere', their_rev: cur ? cur.rev : 0, theirs: null };

  if (op.op === 'delete') {
    if ((op.base_rev ?? 0) < cur.rev) return { op_id: op.op_id, status: 'conflict', kind: 'edited_elsewhere', their_rev: cur.rev, theirs: { cols: cur.cols, fk: cur.fk } };
    const row = { ...cur, rev: cur.rev + 1, deleted: true };
    await emit(row, { op: 'delete', fields: ['*'] });
    return ok(row.rev);
  }
  if (op.op === 'inc') {
    const next = { ...cur, cols: { ...cur.cols }, rev: cur.rev + 1 };
    for (const [k, v] of Object.entries(op.deltas)) if (v !== 0) next.cols[k] = round2(Number(next.cols[k] || 0) + v);
    await emit(next, { op: 'inc', deltas: op.deltas, fields: [] });
    return ok(next.rev);
  }
  // update: field-level merge against what changed since the sender's base revision
  const changed = op.changed || [];
  const since = await tx.fieldsSince(op.tbl, op.sync_id, op.base_rev ?? 0);
  const theirFields = new Set(since.flat());
  const incoming = (f) => (f in op.payload.cols ? op.payload.cols[f] : op.payload.fk[f]);
  const existing = (f) => (f in cur.cols ? cur.cols[f] : cur.fk[f]);
  const clash = changed.filter((f) => theirFields.has(f) && String(existing(f) ?? '') !== String(incoming(f) ?? ''));
  if (clash.length) return { op_id: op.op_id, status: 'conflict', kind: 'same_field', fields: clash, their_rev: cur.rev, theirs: { cols: cur.cols, fk: cur.fk } };
  const next = { ...cur, cols: { ...cur.cols }, fk: { ...cur.fk }, rev: cur.rev + 1 };
  for (const f of changed) { if (f in op.payload.cols) next.cols[f] = op.payload.cols[f]; else if (f in op.payload.fk) next.fk[f] = op.payload.fk[f]; }
  await emit(next, { op: 'update', cols: next.cols, fk: next.fk, fields: changed });
  return since.length ? ok(next.rev, { merged: true, row: { cols: next.cols, fk: next.fk } }) : ok(next.rev);
}

/** Runs the whole batch in ONE store transaction. */
async function applyBatch(store, ops, ctx, { beforeCommit = null } = {}) {
  return store.transaction(async (tx) => {
    const results = [];
    for (const op of ops) {
      const r = await applyOp(tx, op, ctx);
      if (r.status === 'applied') await tx.setDone(op.op_id, r);
      results.push(r);
    }
    if (beforeCommit) await beforeCommit(results);
    return { results };
  });
}

module.exports = { applyBatch, applyOp, validateShape };
