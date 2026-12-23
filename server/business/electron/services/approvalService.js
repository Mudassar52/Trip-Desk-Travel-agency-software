const { getDb } = require('../../src/database/db');
const settingsService = require('./settingsService');
const money = require('./money');

/**
 * Optional approval workflow (OFF by default; switch it on under Approvals).
 * When ON, a person WITHOUT the "Approve Requests" capability who voids a payment, voids a supplier payment, deletes a refund
 * records a refund, cancels a booking above the threshold (or with any cancellation fee waived), or gives an invoice a discount (new or raised) of at least the threshold amount does not change anything: a request is filed instead. A person WITH the
 * capability then approves (the action runs, attributed to the approver) or rejects it. Nobody can decide their own request.
 * People who have the capability act directly, as before.
 */
const ACTIONS = {
  supplier_return_void: (p,who)=>require('./advanceReturnService').reverse(p,who),
  payment_void: (p, who) => require('./paymentService').remove(p.id, { reason: p.reason, userId: who }),
  supplier_payment_void: (p, who) => require('./supplierPaymentService').remove(p.id, { reason: p.reason, userId: who }),
  refund_delete: (p, who) => require('./refundService').remove(p.id, { reason: p.reason, userId: who }),
  refund_create: (p) => require('./refundService').create(p),
  booking_cancel: (p, who) => require('./cancellationService').cancel(p.booking_id, p.payload || {}, { userId: who, approvedBy: who, requestedBy: p.requested_by || null }),
  invoice_create: (p) => require('./invoiceService').create(p),
  invoice_update: (p) => require('./invoiceService').update(p.id, p.payload)
};

function getConfig() {
  return { enabled: settingsService.get('approvals_enabled', 'false') === 'true', threshold: Number(settingsService.get('approvals_threshold', '0')) || 0 };
}
function setConfig({ enabled, threshold }, userId = null) {
  const t = money.round2(threshold);
  if (t < 0) throw new Error('The threshold cannot be negative.');
  settingsService.set('approvals_enabled', enabled ? 'true' : 'false');
  settingsService.set('approvals_threshold', String(t));
  getDb().prepare("INSERT INTO audit_logs (user_id, action, record_type, description) VALUES (?, 'Approval Settings Changed', 'approval', ?)")
    .run(userId, `Approvals ${enabled ? 'ON' : 'OFF'}, threshold ${t}`);
  return getConfig();
}

const isApprover = (user) => !!(user && user.capabilities && user.capabilities.approve_requests);

/**
 * Returns null when the action may run now, or { pendingApproval: true, requestId } after filing a request.
 * `user` is what sessionService.current() returns.
 */
function gate(action, { amount, thresholdAmount = amount, summary, payload }, user) {
  if (!ACTIONS[action]) throw new Error(`Unknown action: ${action}`);
  const cfg = getConfig();
  if (!cfg.enabled || isApprover(user) || money.round2(thresholdAmount) < cfg.threshold) return null;
  const db = getDb();
  if (action === 'refund_create') {
    const table = payload.account_type === 'Cash' ? 'cash_accounts' : 'bank_accounts';
    if (!['Cash','Bank'].includes(payload.account_type) || !Number(payload.account_id) ||
        !db.prepare("SELECT id FROM "+table+" WHERE id=? AND status='Active'").get(payload.account_id))
      throw Error('Select an active Cash or Bank account before submitting the refund.');
  }
  const dup = db.prepare("SELECT id FROM approval_requests WHERE status = 'Pending' AND action = ? AND payload = ?").get(action, JSON.stringify(payload));
  if (dup) return { pendingApproval: true, requestId: dup.id, message: 'This request is already waiting for approval.' };
  const id = db.prepare('INSERT INTO approval_requests (action, summary, amount, payload, requested_by) VALUES (?, ?, ?, ?, ?)')
    .run(action, summary, money.round2(amount), JSON.stringify(payload), user ? user.id : null).lastInsertRowid;
  db.prepare("INSERT INTO audit_logs (user_id, action, record_type, record_id, description) VALUES (?, 'Approval Requested', 'approval', ?, ?)").run(user ? user.id : null, id, summary);
  return { pendingApproval: true, requestId: id, message: 'Sent for approval. Nothing has been changed yet.' };
}

function decide(id, approve, { note = null, user }) {
  const db = getDb();
  const r = db.prepare('SELECT * FROM approval_requests WHERE id = ?').get(id);
  if (!r) throw new Error('Request not found.');
  if (r.status !== 'Pending') throw new Error(`This request was already ${r.status.toLowerCase()}.`);
  if (user && r.requested_by === user.id) throw new Error('You cannot decide your own request. Ask another approver.');
  const mark = (status, resultNote) => db.prepare("UPDATE approval_requests SET status = ?, decided_by = ?, decided_at = datetime('now'), decision_note = ?, result_note = ? WHERE id = ?")
    .run(status, user ? user.id : null, note ? String(note).trim() : null, resultNote, id);
  if (!approve) {
    mark('Rejected', null);
    db.prepare("INSERT INTO audit_logs (user_id, action, record_type, record_id, description) VALUES (?, 'Approval Rejected', 'approval', ?, ?)").run(user ? user.id : null, id, r.summary);
    return { status: 'Rejected' };
  }
  try {
    const payload = JSON.parse(r.payload);
    ACTIONS[r.action]({ ...payload, reason: `${payload.reason ? payload.reason + ' - ' : ''}requested by user #${r.requested_by}, approved by user #${user ? user.id : '?'}` }, user ? user.id : null);
  } catch (e) {
    mark('Failed', e.message); // e.g. the period was locked meanwhile, or the record changed - the request stays visible with the reason
    throw new Error(`Approved, but the action could not run: ${e.message}`);
  }
  mark('Approved', 'Done');
  db.prepare("INSERT INTO audit_logs (user_id, action, record_type, record_id, description) VALUES (?, 'Approval Granted', 'approval', ?, ?)").run(user ? user.id : null, id, r.summary);
  return { status: 'Approved' };
}

function cancel(id, user) {
  const db = getDb();
  const r = db.prepare('SELECT * FROM approval_requests WHERE id = ?').get(id);
  if (!r) throw new Error('Request not found.');
  if (r.status !== 'Pending') throw new Error(`This request was already ${r.status.toLowerCase()}.`);
  if (!isApprover(user) && r.requested_by !== (user && user.id)) throw new Error('Only the person who made the request can withdraw it.');
  db.prepare("UPDATE approval_requests SET status = 'Cancelled', decided_by = ?, decided_at = datetime('now') WHERE id = ?").run(user ? user.id : null, id);
  return { status: 'Cancelled' };
}

/** Amount and a readable label of the record an action is about; throws a clear error when it does not exist. */
function lookup(kind, id) {
  const db = getDb();
  const q = {
    supplier_payment: ['SELECT sp.amount AS amount, s.name AS label FROM supplier_payments sp LEFT JOIN suppliers s ON s.id = sp.supplier_id WHERE sp.id = ?', 'Supplier payment not found.'],
    refund: ['SELECT r.refund_amount AS amount, c.full_name AS label FROM refunds r LEFT JOIN customers c ON c.id = r.customer_id WHERE r.id = ?', 'Refund not found.']
  }[kind];
  const row = db.prepare(q[0]).get(id);
  if (!row) throw new Error(q[1]);
  return { amount: row.amount, label: row.label || kind };
}

/** Approvers see everything; everybody else sees only the requests they made. */
function list({ status = 'All', page = 1, pageSize = 25 } = {}, user) {
  const db = getDb();
  const where = []; const p = {};
  if (status && status !== 'All') { where.push('r.status = @status'); p.status = status; }
  if (!isApprover(user)) { where.push('r.requested_by = @me'); p.me = user ? user.id : -1; }
  const w = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const total = db.prepare(`SELECT COUNT(*) AS c FROM approval_requests r ${w}`).get(p).c;
  const rows = db.prepare(
    `SELECT r.id, r.action, r.summary, r.amount, r.status, r.requested_at, r.decided_at, r.decision_note, r.result_note, u1.full_name AS requested_by_name, u2.full_name AS decided_by_name
       FROM approval_requests r LEFT JOIN users u1 ON u1.id = r.requested_by LEFT JOIN users u2 ON u2.id = r.decided_by
       ${w} ORDER BY (r.status = 'Pending') DESC, r.id DESC LIMIT @limit OFFSET @offset`
  ).all({ ...p, limit: pageSize, offset: (Math.max(1, page) - 1) * pageSize });
  return { rows, total, page, pageSize };
}
function pendingCount(user) {
  return isApprover(user) ? getDb().prepare("SELECT COUNT(*) AS c FROM approval_requests WHERE status = 'Pending'").get().c : 0;
}

module.exports = { lookup, ACTIONS, getConfig, setConfig, gate, decide, cancel, list, pendingCount, isApprover };
