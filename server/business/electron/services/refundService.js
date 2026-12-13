const { getDb } = require('../../src/database/db');
const paymentService = require('./paymentService');
const money = require('./money');
const voidArchive = require('./voidArchive');
const { resolvePaymentDate } = require('./dateUtil');

/**
 * Refunds reuse paymentService's existing payment_type='Refund' handling
 * (Section 63: don't duplicate working calculations) for the invoice/
 * booking balance and customer ledger math, which is already tested and
 * correct. This service adds the structured fields Section 39 asks for
 * (reason, refund date, staff) on top, in the dedicated `refunds` table.
 */
function validate(payload) {
  if (!payload.customer_id) throw new Error('A customer must be selected.');
  if (!(Number(payload.refund_amount) > 0)) throw new Error('Refund amount must be greater than zero.');
}

function list({ customerId = null, page = 1, pageSize = 20 } = {}) {
  const db = getDb();
  const conditions = [];
  const params = {};
  if (customerId) { conditions.push('r.customer_id = @customerId'); params.customerId = customerId; }
  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';

  const total = db.prepare(`SELECT COUNT(*) AS c FROM refunds r ${where}`).get(params).c;
  const offset = (Math.max(1, page) - 1) * pageSize;
  const rows = db
    .prepare(
      `SELECT r.*, c.full_name AS customer_name, b.booking_code, i.invoice_number
       FROM refunds r
       JOIN customers c ON c.id = r.customer_id
       LEFT JOIN bookings b ON b.id = r.booking_id
       LEFT JOIN invoices i ON i.id = r.invoice_id
       ${where} ORDER BY r.created_at DESC, r.id DESC LIMIT @limit OFFSET @offset`
    )
    .all({ ...params, limit: pageSize, offset });

  return { rows, total, page, pageSize };
}

function create(payload) {
  return getDb().transaction(() => issue(payload))();
}

function issue(payload) {
  validate(payload);
  const db = getDb();
  const customer = db.prepare('SELECT id FROM customers WHERE id = ?').get(payload.customer_id);
  if (!customer) throw new Error('Selected customer does not exist.');

  const amount = money.round2(payload.refund_amount);
  if (amount <= 0) throw new Error('Refund amount must be at least 0.01.');
  const refundDate = resolvePaymentDate(db, payload.refund_date); // back-dating allowed, future not

  // Reuse paymentService's Refund path for correct invoice/booking/ledger math.
  const { id: paymentId } = paymentService.create({
    customer_id: payload.customer_id,
    booking_id: payload.booking_id || null,
    invoice_id: payload.invoice_id || null,
    amount,
    payment_method: payload.payment_method || 'Bank Transfer',
    payment_type: 'Refund',
    payment_date: payload.refund_date || null,
    reference: payload.reference || ('Refund' + (payload.invoice_id ? ' invoice ' + payload.invoice_id : payload.booking_id ? ' booking ' + payload.booking_id : '') + (payload.notes ? ': ' + payload.notes.slice(0, 60) : '')),
    notes: payload.reason || null,
    account_type: payload.account_type || null,
    account_id: payload.account_id || null,
    received_amount: null
  });

  // Keep the actual links chosen by the payment service, including auto-selected invoices.
  const posted = db.prepare('SELECT p.invoice_id, COALESCE(p.booking_id, i.booking_id) AS booking_id FROM payments p LEFT JOIN invoices i ON i.id = p.invoice_id WHERE p.id = ?').get(paymentId);
  const result = db
    .prepare(
      `INSERT INTO refunds (customer_id, booking_id, invoice_id, payment_id, refund_amount, refund_date, reason, payment_method, account_type, account_id, notes, staff_id)
       VALUES (@customer_id, @booking_id, @invoice_id, @payment_id, @refund_amount, COALESCE(@refund_date, datetime('now')), @reason, @payment_method, @account_type, @account_id, @notes, @staff_id)`
    )
    .run({
      customer_id: payload.customer_id,
      booking_id: posted.booking_id,
      invoice_id: posted.invoice_id,
      payment_id: paymentId,
      refund_amount: amount,
      refund_date: refundDate,
      reason: payload.reason || null,
      payment_method: payload.payment_method || 'Bank Transfer',
      account_type: payload.account_type || null,
      account_id: payload.account_id || null,
      notes: payload.notes || null,
      staff_id: payload.staff_id || null
    });

  db.prepare(
    `INSERT INTO audit_logs (action, record_type, record_id, description) VALUES ('Refund Issued', 'refund', ?, ?)`
  ).run(result.lastInsertRowid, `Refund of ${amount} issued to customer #${payload.customer_id}`);
  // A refund that had been waiting for approval after a cancellation has now reached the invoice: finish crediting the invoice.
  require('./cancellationService').afterRefund(db, posted.booking_id, result.lastInsertRowid, payload.staff_id || null);

  return { id: result.lastInsertRowid, paymentId };
}

/** Voids a refund by voiding its underlying payment (reverses invoice/booking/ledger/account), then removes the refund record. */
function remove(id, opts = {}) {
  return getDb().transaction(() => voidRefund(id, opts))();
}

function voidRefund(id, opts) {
  const db = getDb();
  const refund = db.prepare('SELECT * FROM refunds WHERE id = ?').get(id);
  if (!refund) throw new Error('Refund not found.');
  const linkedBooking = refund.booking_id || (refund.invoice_id && db.prepare('SELECT booking_id FROM invoices WHERE id = ?').get(refund.invoice_id)?.booking_id);
  if (require('./cancellationService').hasActiveCredit(db, linkedBooking)) {
    throw new Error('This refund belongs to a cancelled booking whose invoice was already credited. Set the booking back from Cancelled first (that reverses the credit), then void the refund if the money never left.');
  }

  // Detach the FK reference before voiding the underlying payment, so
  // paymentService.remove() can delete that payment row without a
  // foreign-key conflict from this refund still pointing at it.
  voidArchive.archive(db, 'refund', refund, { reason: opts.reason, userId: opts.userId, partyId: refund.customer_id });
  db.prepare('UPDATE refunds SET payment_id = NULL WHERE id = ?').run(id);

  if (refund.payment_id) {
    paymentService.remove(refund.payment_id, opts);
  }
  db.prepare('DELETE FROM refunds WHERE id = ?').run(id);
  db.prepare(
    `INSERT INTO audit_logs (action, record_type, record_id, description) VALUES ('Refund Voided', 'refund', ?, ?)`
  ).run(id, `Refund #${id} voided`);

  return { success: true };
}

module.exports = { list, create, remove };
