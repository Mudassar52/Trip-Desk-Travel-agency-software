const {standard:accountMethod,assertCompatible}=require('./paymentMethod');
/**
 * Supplier side of a cancellation: what each supplier has to hand back, and the money that really came back.
 *
 *   Original payable     what the booking's bills with this supplier came to
 *   Amount paid          what had already been paid to the supplier on them
 *   Supplier charge      what the supplier keeps for the cancellation (its own cost - never agency income)
 *   Refund due           paid - charge: the money the supplier still has to return (the unpaid part of the bills was simply credited)
 *   Refund received      receipts recorded against it
 *   Outstanding          due - received
 *   Status               Pending -> Partially Settled -> Settled; Disputed is set by hand while the supplier contests it
 *
 * A supplier refund is NEVER assumed because the customer's booking was cancelled: only a recorded receipt counts, and only then does the
 * Cash/Bank account go up and the cost of the booking come down (General Ledger, Profit and the Dashboard all follow the receipt).
 * A receipt must carry a reference, and the same reference can't be used twice on one settlement - so a retried click can't post twice.
 */
const { getDb } = require('../../src/database/db');
const money = require('./money');
const accountService = require('./accountService');
const periodLock = require('./periodLockService');

const STATUSES = ['Pending', 'Partially Settled', 'Settled', 'Disputed'];

function statusFor(due, received, disputed) {
  if (disputed) return 'Disputed';
  if (due <= 0.004 || received >= due - 0.004) return 'Settled';
  return received > 0 ? 'Partially Settled' : 'Pending';
}

function list({ status = null, supplier_id = null, from = null, to = null, page = 1, pageSize = 25 } = {}) {
  const db = getDb();
  const where = ["s.status <> 'Reversed'"]; const p = {};
  if (status) { where.push('s.status = @status'); p.status = status; }
  if (supplier_id) { where.push('s.supplier_id = @sup'); p.sup = Number(supplier_id); }
  if (from) { where.push('COALESCE(c.cancel_date,te.event_date) >= @from'); p.from = from; }
  if (to) { where.push('COALESCE(c.cancel_date,te.event_date) <= @to'); p.to = to; }
  const base = `FROM supplier_cancellation_settlements s LEFT JOIN booking_cancellations c ON c.id = s.cancellation_id LEFT JOIN ticket_events te ON te.id=s.ticket_event_id
      JOIN bookings b ON b.id = s.booking_id JOIN suppliers sp ON sp.id = s.supplier_id WHERE ${where.join(' AND ')}`;
  const total = db.prepare(`SELECT COUNT(*) AS c ${base}`).get(p).c;
  const size = Math.min(Math.max(Number(pageSize) || 25, 1), 200); const pg = Math.max(Number(page) || 1, 1);
  const rows = db.prepare(`SELECT s.*, sp.name AS supplier_name, b.booking_code, COALESCE(c.cancel_date,te.event_date) AS cancel_date, (s.refund_due - s.refund_received) AS outstanding ${base}
      ORDER BY COALESCE(c.cancel_date,te.event_date) DESC, s.id DESC LIMIT @lim OFFSET @off`).all({ ...p, lim: size, off: (pg - 1) * size });
  const t = db.prepare(`SELECT COALESCE(SUM(s.refund_due),0) AS due, COALESCE(SUM(s.refund_received),0) AS rec,
      COALESCE(SUM(CASE WHEN s.status IN ('Pending','Partially Settled','Disputed') THEN 1 ELSE 0 END),0) AS open_count ${base}`).get(p);
  return { rows, total, page: pg, pageSize: size, totals: { refund_due: money.round2(t.due), refund_received: money.round2(t.rec), outstanding: money.round2(t.due - t.rec), open: t.open_count } };
}

function get(id) {
  const db = getDb();
  const s = db.prepare(`SELECT s.*, sp.name AS supplier_name, b.booking_code FROM supplier_cancellation_settlements s
      JOIN suppliers sp ON sp.id = s.supplier_id JOIN bookings b ON b.id = s.booking_id WHERE s.id = ?`).get(Number(id));
  if (!s) throw new Error('Supplier settlement not found.');
  s.receipts = db.prepare('SELECT * FROM supplier_refund_receipts WHERE settlement_id = ? ORDER BY id').all(s.id);
  return s;
}

/** Records money received back from the supplier. Inside one transaction: receipt row, Cash/Bank account up, settlement status, audit. */
function recordReceipt(id, payload = {}, userId = null) {
  assertCompatible(payload.account_type,payload.payment_method);
  const db = getDb();
  const amount = money.round2(Number(payload.amount));
  if (!Number.isFinite(amount) || amount <= 0) throw new Error('Enter the amount received from the supplier.');
  const reference = String(payload.reference || '').trim();
  if (!reference) throw new Error('Enter the reference of this refund (bank reference / receipt number) - it also protects against recording it twice.');
  const accountType = payload.account_type; const accountId = Number(payload.account_id);
  if (!['Bank', 'Cash'].includes(accountType) || !accountId) throw new Error('Choose the Bank or Cash account the money came into.');
  const date = String(payload.receipt_date || '').slice(0, 10) || db.prepare("SELECT date('now') AS d").get().d;
  periodLock.assertOpen(date, 'This supplier refund');
  let receiptId;
  db.transaction(() => {
    const s = db.prepare('SELECT * FROM supplier_cancellation_settlements WHERE id = ? FOR UPDATE').get(Number(id));
    if (!s) throw new Error('Supplier settlement not found.');
    if (s.status === 'Reversed') throw new Error('This cancellation was reversed; there is nothing to receive.');
    if(s.ticket_event_id && !db.prepare("SELECT id FROM "+(accountType==='Cash'?'cash_accounts':'bank_accounts')+" WHERE id=? AND status='Active'").get(accountId)) throw Error('Select an active account.');
    const day=s.ticket_event_id ? db.prepare("SELECT event_date AS cancel_date,date('now') AS today FROM ticket_events WHERE id=?").get(s.ticket_event_id) : db.prepare("SELECT cancel_date,date('now') AS today FROM booking_cancellations WHERE id=?").get(s.cancellation_id);
    if(date<day.cancel_date || date>day.today || !/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(Date.parse(date)) || new Date(date).toISOString().slice(0,10)!==date)throw Error('Use a valid receipt date from cancellation through today.');
    if (db.prepare('SELECT 1 FROM supplier_refund_receipts WHERE settlement_id = ? AND LOWER(TRIM(reference)) = LOWER(?)').get(s.id, reference)) {
      throw new Error(`A refund with reference "${reference}" is already recorded on this settlement - it was not recorded again.`);
    }
    if(s.ticket_event_id && (amount!==Number(payload.amount)||!money.eq(payload.expected_remaining,money.sub(s.refund_due,s.refund_received)))) throw Error('Check the supplier balance in Air Tickets and refresh.');
    const left = money.round2(s.refund_due - s.refund_received);
    if (amount > left + 0.004) throw new Error(`The supplier only owes ${left} more on this cancellation; ${amount} is too much.`);
    const info = db.prepare(`INSERT INTO supplier_refund_receipts (settlement_id, supplier_id, booking_id, amount, receipt_date, payment_method, account_type, account_id, reference, notes, staff_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(s.id, s.supplier_id, s.booking_id, amount, date, payload.payment_method || accountMethod(payload.account_type) || 'Bank Transfer', accountType, accountId, reference, payload.notes || null, userId);
    receiptId = Number(info.lastInsertRowid);
    accountService.postTransaction(db, { account_type: accountType, account_id: accountId, amount, direction: 'In', transaction_type: 'Supplier Refund', reference_type: 'supplier_refund_receipt', reference_id: receiptId, description: `Refund received from supplier for ${s.booking_id ? 'booking #' + s.booking_id : 'cancellation'} (${reference})`, date });
    const received = money.add(s.refund_received, amount);
    const status = statusFor(s.refund_due, received, s.status === 'Disputed' && payload.keep_disputed);
    db.prepare("UPDATE supplier_cancellation_settlements SET refund_received = ?, status = ?, updated_at = datetime('now') WHERE id = ?").run(received, status, s.id);
    db.prepare("INSERT INTO audit_logs (user_id, action, record_type, record_id, description) VALUES (?, 'Supplier Refund Received', 'supplier_settlement', ?, ?)")
      .run(userId, s.id, `Received ${amount} from supplier #${s.supplier_id} (ref ${reference}); ${money.round2(s.refund_due - received)} still outstanding. Settlement ${s.status} -> ${status}.`);
  })();
  return { id: receiptId, settlement: get(id) };
}

/** A mistaken receipt: the account is reversed, the receipt stays listed as Voided, the settlement re-opens. Nothing is deleted. */
function voidReceipt(receiptId, { reason, userId = null } = {}) {
  const db = getDb();
  const why = String(reason || '').trim();
  if (!why) throw new Error('Enter the reason for voiding this receipt.');
  db.transaction(() => {
    const r = db.prepare('SELECT * FROM supplier_refund_receipts WHERE id = ? FOR UPDATE').get(Number(receiptId));
    if (!r) throw new Error('Receipt not found.');
    if (r.status === 'Voided') throw new Error('This receipt is already voided.');
    periodLock.assertOpen(r.receipt_date, 'This supplier refund');
    accountService.postTransaction(db, { account_type: r.account_type, account_id: r.account_id, amount: r.amount, direction: 'Out', date:r.receipt_date, transaction_type: 'Supplier Refund Reversal', reference_type: 'supplier_refund_receipt', reference_id: r.id, description: `Reversal of supplier refund ${r.reference}: ${why}` });
    db.prepare("UPDATE supplier_refund_receipts SET status = 'Voided', voided_at = datetime('now'), void_reason = ? WHERE id = ?").run(why, r.id);
    const s = db.prepare('SELECT * FROM supplier_cancellation_settlements WHERE id = ? FOR UPDATE').get(r.settlement_id);
    const received = money.round2(Math.max(s.refund_received - r.amount, 0));
    db.prepare("UPDATE supplier_cancellation_settlements SET refund_received = ?, status = ?, updated_at = datetime('now') WHERE id = ?")
      .run(received, s.status === 'Reversed' ? 'Reversed' : statusFor(s.refund_due, received, s.status==='Disputed'), s.id);
    db.prepare("INSERT INTO audit_logs (user_id, action, record_type, record_id, description) VALUES (?, 'Supplier Refund Voided', 'supplier_settlement', ?, ?)").run(userId, s.id, `Receipt ${r.reference} (${r.amount}) voided: ${why}`);
  })();
  return { success: true };
}

/** Pending / Partially Settled / Settled follow the money; Disputed is the one status set by hand (and cleared by choosing Pending). */
function setStatus(id, { status, notes = null, userId = null } = {}) {
  const db = getDb();
  if (!['Disputed', 'Pending'].includes(status)) throw new Error('Only "Disputed" can be set by hand; the other statuses follow the money received.');
  db.transaction(() => {
    const s = db.prepare('SELECT * FROM supplier_cancellation_settlements WHERE id = ? FOR UPDATE').get(Number(id));
    if (!s) throw new Error('Supplier settlement not found.');
    if (s.status === 'Reversed') throw new Error('This cancellation was reversed.');
    const next = status === 'Disputed' ? 'Disputed' : statusFor(s.refund_due, s.refund_received, false);
    db.prepare("UPDATE supplier_cancellation_settlements SET status = ?, notes = COALESCE(?, notes), updated_at = datetime('now') WHERE id = ?").run(next, notes, s.id);
    db.prepare("INSERT INTO audit_logs (user_id, action, record_type, record_id, description) VALUES (?, 'Supplier Settlement Status', 'supplier_settlement', ?, ?)").run(userId, s.id, `${s.status} -> ${next}${notes ? ': ' + notes : ''}`);
  })();
  return get(id);
}

module.exports = { STATUSES, list, get, recordReceipt, voidReceipt, setStatus };
