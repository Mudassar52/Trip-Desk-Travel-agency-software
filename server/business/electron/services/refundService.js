const {standard:accountMethod,assertCompatible}=require('./paymentMethod');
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
      `SELECT r.*, (bc.status='Active' AND bc.accrue_returns) AS can_reopen, rp.advance_source_id, rp.reference AS refund_reference, c.full_name AS customer_name, b.booking_code, i.invoice_number
       FROM refunds r
       LEFT JOIN payments rp ON rp.id=r.payment_id
       LEFT JOIN booking_cancellations bc ON bc.id=r.cancellation_id
       JOIN customers c ON c.id = r.customer_id
       LEFT JOIN bookings b ON b.id = r.booking_id
       LEFT JOIN invoices i ON i.id = r.invoice_id
       ${where} ORDER BY r.created_at DESC, r.id DESC LIMIT @limit OFFSET @offset`
    )
    .all({ ...params, limit: pageSize, offset });

  return { rows, total, page, pageSize };
}

// Gate on the total obligation so instalments cannot bypass the approval threshold.
function approvalAmount(payload){
  assertCompatible(payload.account_type,payload.payment_method);
  const db=getDb();
  const id=payload.booking_id||(payload.invoice_id&&db.prepare('SELECT booking_id FROM invoices WHERE id=?').get(payload.invoice_id)?.booking_id);
  const row=id&&db.prepare("SELECT refund_amount FROM booking_cancellations WHERE booking_id=? AND status='Active' AND refund_id IS NULL ORDER BY id DESC LIMIT 1").get(id);
  const ticket=payload.ticket_event_id && db.prepare('SELECT customer_amount FROM ticket_events WHERE id=?').get(payload.ticket_event_id);
  return Math.max(Number(payload.refund_amount),row?.refund_amount||0,ticket?.customer_amount||0);
}

function create(payload) {
  assertCompatible(payload.account_type,payload.payment_method);
  return getDb().transaction(() => issue(payload))();
}

function issue(payload) {
  validate(payload);
  const db = getDb();
  const customer = db.prepare('SELECT id FROM customers WHERE id = ?').get(payload.customer_id);
  if (!customer) throw new Error('Selected customer does not exist.');

  const amount = money.round2(payload.refund_amount);
  if (amount <= 0) throw new Error('Refund amount must be at least 0.01.');
  const bookingId = payload.booking_id || (payload.invoice_id && db.prepare('SELECT booking_id FROM invoices WHERE id = ?').get(payload.invoice_id)?.booking_id);
  const cancellation = bookingId && db.prepare("SELECT * FROM booking_cancellations WHERE booking_id = ? AND COALESCE(status,'Active')='Active' ORDER BY id DESC LIMIT 1 FOR UPDATE").get(bookingId);
  if(payload.cancellation_id && (!cancellation || cancellation.id!==Number(payload.cancellation_id) || cancellation.refund_id || !cancellation.refund_amount)){
    throw Error('Cancellation changed or already paid. Refresh the register.');
  }
  if(cancellation?.accrue_returns && cancellation.refund_id)throw Error('Cancellation refund already paid.');
  if(cancellation && !cancellation.refund_id && cancellation.refund_amount>0 && (!cancellation.refund_pending_approval||cancellation.accrue_returns)){
    const paid=db.prepare('SELECT COALESCE(SUM(refund_amount),0) AS n FROM refunds WHERE cancellation_id=?').get(cancellation.id).n;
    const remaining=money.sub(cancellation.refund_amount,paid);
    if(amount!==Number(payload.refund_amount)||amount>remaining)throw Error('Refund exceeds remaining balance or has invalid decimals. Remaining '+remaining+'.');
    if(payload.expected_remaining!=null && !money.eq(payload.expected_remaining,remaining))throw Error('Refund balance changed. Refresh the register before recording another payout.');
    const ref=String(payload.reference||'').trim();
    if(amount<remaining || paid>0){
      if(!payload.cancellation_id || !ref || ref.length>120)throw Error('Use Cancellations and enter a unique reference for each partial refund.');
      if(!cancellation.accrue_returns){
        // An older deferred cancellation only adopts the accrual basis if explicitly split in an open period.
        require('./periodLockService').assertOpen(cancellation.cancel_date,'Cancellation credit');
        db.prepare('UPDATE booking_cancellations SET accrue_returns=true WHERE id=?').run(cancellation.id);
      }
      const table=payload.account_type==='Cash'?'cash_accounts':'bank_accounts';
      if(!['Cash','Bank'].includes(payload.account_type)||!db.prepare("SELECT id FROM "+table+" WHERE id=? AND status='Active'").get(payload.account_id||null))throw Error('Choose an active cash or bank account.');
    }
    if(ref&&db.prepare('SELECT r.id FROM refunds r JOIN payments p ON r.payment_id=p.id WHERE r.cancellation_id=? AND LOWER(TRIM(p.reference))=LOWER(?)').get(cancellation.id,ref))throw Error('This reference is already recorded for this cancellation.');
    payload={...payload,reference:ref};
    if(!payload.account_type || !payload.account_id)throw Error('Choose the cash or bank account for this payout.');
  }
  const source=payload.advance_source_id!=null ? require('./advanceReturnService').check(db,false,payload) : null;
  const refundDate = resolvePaymentDate(db, payload.refund_date); // back-dating allowed, future not

  if(cancellation?.accrue_returns && refundDate && refundDate.slice(0,10)<cancellation.cancel_date) throw Error('Refund cannot precede cancellation.');
  const ticket=payload.ticket_event_id && require('./ticketReturns').payout(db,payload,amount,refundDate?.slice(0,10)||db.prepare("SELECT date('now') AS d").get().d);
  // Reuse paymentService's Refund path for correct invoice/booking/ledger math.
  const { id: paymentId } = paymentService.create({
    customer_id: payload.customer_id,
    booking_id: payload.booking_id || null,
    invoice_id: payload.invoice_id || null,
    amount,
    payment_method: payload.payment_method || accountMethod(payload.account_type) || 'Bank Transfer',
    payment_type: 'Refund',
    payment_date: payload.refund_date || null,
    reference: payload.reference || ('Refund' + (payload.invoice_id ? ' invoice ' + payload.invoice_id : payload.booking_id ? ' booking ' + payload.booking_id : '') + (payload.notes ? ': ' + payload.notes.slice(0, 60) : '')),
    notes: payload.reason || null,
    account_type: payload.account_type || null,
    account_id: payload.account_id || null,
    received_amount: null
  },source?.id,!!ticket);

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
      payment_method: payload.payment_method || accountMethod(payload.account_type) || 'Bank Transfer',
      account_type: payload.account_type || null,
      account_id: payload.account_id || null,
      notes: payload.notes || null,
      staff_id: payload.staff_id || null
    });

  db.prepare(
    `INSERT INTO audit_logs (action, record_type, record_id, description) VALUES ('Refund Issued', 'refund', ?, ?)`
  ).run(result.lastInsertRowid, `Refund of ${amount} issued to customer #${payload.customer_id}`);
  if(cancellation && cancellation.refund_amount>0 && !cancellation.refund_id){
    db.prepare('UPDATE refunds SET cancellation_id=? WHERE id=?').run(cancellation.id,result.lastInsertRowid);
  }
  if(ticket){
    const credit=require('./creditNoteService').createCustomerCredit({invoice_id:ticket.paid_invoice_id,amount,note_date:ticket.event_date,reason:'Ticket '+ticket.ticket_no+' · '+ticket.passenger_name},payload.staff_id,true);
    db.prepare('UPDATE refunds SET ticket_event_id=?,ticket_credit_id=? WHERE id=?').run(ticket.id,credit.id,result.lastInsertRowid);
  }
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
  const refund = db.prepare('SELECT * FROM refunds WHERE id = ? FOR UPDATE').get(id);
  if (!refund) throw new Error('Refund not found.');
  if(refund.ticket_credit_id){
    if(!String(opts.reason||'').trim())throw Error('Enter a reason for voiding the ticket payout.');
    require('./creditNoteService').voidNote(refund.ticket_credit_id,{...opts,payoutCorrection:true});
  }
  if(refund.cancellation_id){
    const cancel=db.prepare('SELECT * FROM booking_cancellations WHERE id=? FOR UPDATE').get(refund.cancellation_id);
    if(cancel?.status==='Active'){
      if(!String(opts.reason||'').trim())throw Error('Enter a reason for voiding the payout.');
      if(cancel.refund_id){
        if(!cancel.accrue_returns)
          throw Error('This legacy cancellation has no pending credit support. Review the original cancellation before correcting it.');
        require('./cancellationService').reopenCancellationRefund(db,cancel,refund,opts);
      }
    }
  }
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
    paymentService.remove(refund.payment_id, {...opts,cancellationCorrection:!!refund.cancellation_id});
  }
  db.prepare('DELETE FROM refunds WHERE id = ?').run(id);
  db.prepare(
    `INSERT INTO audit_logs (action, record_type, record_id, description) VALUES ('Refund Voided', 'refund', ?, ?)`
  ).run(id, `Refund #${id} voided`);

  return { success: true };
}

module.exports = { list, create, remove, approvalAmount };
