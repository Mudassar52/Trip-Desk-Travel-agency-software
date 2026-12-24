const {standard:accountMethod,assertCompatible}=require('./paymentMethod');
const { getDb } = require('../../src/database/db');
const periodLock = require('./periodLockService');
const documentCurrency = require('./documentCurrency');
const ledgerService = require('./ledgerService');
const accountService = require('./accountService');
const { deriveStatus } = require('./invoiceService');
const bookingPaidSync = require('./bookingPaidSync');
const money = require('./money');
const voidArchive = require('./voidArchive');

const PAYMENT_METHODS = ['Cash', 'Bank Transfer', 'Card', 'Cheque', 'Online', 'Online Transfer', 'Other'];
const PAYMENT_TYPES = ['Advance', 'Partial', 'Full', 'Refund'];

function validate(payload) {
  if (!payload.customer_id) throw new Error('A customer must be selected.');
  if (!(Number(payload.amount) > 0)) throw new Error('Amount must be greater than zero.');
  if (!PAYMENT_METHODS.includes(payload.payment_method)) throw new Error('Please select a valid payment method.');
  if (!PAYMENT_TYPES.includes(payload.payment_type)) throw new Error('Please select a valid payment type.');
  if (money.round2(payload.amount) <= 0) throw new Error('Amount must be at least 0.01.');
  if (payload.payment_date && !/^\d{4}-\d{2}-\d{2}/.test(String(payload.payment_date))) throw new Error('Payment date must look like YYYY-MM-DD.');
}

/** The payment's own date (back-dating allowed, future dates not), stored with the current time of day. */
function resolvePaymentDate(db, raw) {
  if (!raw) return null; // caller falls back to datetime('now')
  const day = String(raw).slice(0, 10);
  if (Number.isNaN(Date.parse(day)) || new Date(day).toISOString().slice(0, 10) !== day) throw new Error('Payment date is not a valid date.');
  const today = db.prepare("SELECT date('now') AS d").get().d;
  if (day > today) throw new Error('A payment cannot be dated in the future.');
  const time = db.prepare("SELECT time('now') AS t").get().t;
  return `${day} ${time}`;
}

function list({ mismatchesOnly = false, customerId = null, dateFrom = null, dateTo = null, page = 1, pageSize = 20 } = {}) {
  const db = getDb();
  const conditions = [];
  if (mismatchesOnly===true) conditions.push(require('./paymentMethod').conflictFilter('p'));
  const params = {};
  if (customerId) {
    conditions.push('p.customer_id = @customerId');
    params.customerId = customerId;
  }
  if (dateFrom) { conditions.push('date(p.payment_date) >= date(@dateFrom)'); params.dateFrom = dateFrom; }
  if (dateTo) { conditions.push('date(p.payment_date) <= date(@dateTo)'); params.dateTo = dateTo; }
  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';

  const total = db.prepare(`SELECT COUNT(*) AS c FROM payments p ${where}`).get(params).c;
  const offset = (Math.max(1, page) - 1) * pageSize;
  const rows = db
    .prepare(
      `SELECT p.*, CASE WHEN p.payment_type='Refund' THEN
          (SELECT rf.id FROM refunds rf WHERE rf.payment_id=p.id ORDER BY rf.id DESC LIMIT 1)
        END AS linked_refund_id, (SELECT COALESCE(SUM(a.amount),0) FROM advance_applications a WHERE a.payment_id=p.id) AS advance_used,
        (SELECT json_agg(json_build_object('number',inv.invoice_number,'amount',a.amount) ORDER BY a.id)
           FROM advance_applications a JOIN invoices inv ON inv.id=a.invoice_id
          WHERE a.payment_id=p.id) AS allocations, (SELECT COALESCE(SUM(amount),0) FROM payments WHERE advance_source_id IS NOT NULL AND advance_source_id=p.id) AS advance_returned, c.full_name AS customer_name, i.invoice_number, b.booking_code, CASE WHEN p.payment_type='Refund' THEN
          (SELECT bc.id FROM refunds rf JOIN booking_cancellations bc ON bc.id=rf.cancellation_id
           WHERE rf.payment_id=p.id AND bc.booking_id=COALESCE(p.booking_id,i.booking_id) ORDER BY bc.id DESC LIMIT 1)
        END AS cancellation_id
       FROM payments p
       JOIN customers c ON c.id = p.customer_id
       LEFT JOIN invoices i ON i.id = p.invoice_id
       LEFT JOIN bookings b ON b.id = COALESCE(p.booking_id,i.booking_id)
       ${where}
       ORDER BY p.created_at DESC, p.id DESC LIMIT @limit OFFSET @offset`
    )
    .all({ ...params, limit: pageSize, offset });

  return { rows, total, page, pageSize };
}

function get(id) {
  const db = getDb();
  const row = db
    .prepare(
      `SELECT p.*, c.full_name AS customer_name, i.invoice_number, b.booking_code
       FROM payments p
       JOIN customers c ON c.id = p.customer_id
       LEFT JOIN invoices i ON i.id = p.invoice_id
       LEFT JOIN bookings b ON b.id = p.booking_id
       WHERE p.id = ?`
    )
    .get(id);
  if (!row) throw new Error('Payment not found.');
  return row;
}

/** The booking's own invoice that can take this payment (oldest first); null when it has none, or none with room. */
function invoiceForBookingPayment(db, bookingId, customerId, amount, isRefund) {
  const invoices = db.prepare(
    `SELECT id, paid_amount, remaining_amount FROM invoices
     WHERE booking_id = ? AND customer_id = ? AND status <> 'Cancelled' ORDER BY invoice_date, id`
  ).all(bookingId, customerId);
  const target = invoices.find(i => money.gte(isRefund ? money.sub(i.paid_amount, bookingPaidSync.invoiceCredit(db, i.id)) : i.remaining_amount, amount));
  if (isRefund && invoices.length && !target) throw new Error('No single invoice has enough paid funds. Check the booking and refund each paid invoice separately.');
  return target || null;
}

function generalReceipts(db, customerId) {
  return db.prepare(`SELECT COALESCE(SUM(CASE WHEN payment_type = 'Refund' THEN -amount ELSE amount END),0) AS balance
    FROM payments WHERE customer_id = ? AND invoice_id IS NULL AND booking_id IS NULL AND advance_source_id IS NULL AND payment_type <> 'Advance'`).get(customerId).balance;
}

function create(payload, advanceSource=null, ticketPayout=false) {
  assertCompatible(payload.account_type,payload.payment_method);
  if (!payload.payment_method) payload={...payload,payment_method:accountMethod(payload.account_type)};
  validate(payload);
  const db = getDb();
  const customer = db.prepare('SELECT id FROM customers WHERE id = ?').get(payload.customer_id);
  if (!customer) throw new Error('Selected customer does not exist.');
  const paymentDate = resolvePaymentDate(db, payload.payment_date);
  periodLock.assertOpen(paymentDate, 'This payment');

  const amount = money.round2(payload.amount);
  const isRefund = payload.payment_type === 'Refund';
  const delta = isRefund ? -amount : amount;

  // Double-payment guard (master prompt: "Prevent double payment"). A real
  // cheque number / bank transaction id is the one thing that identifies a
  // payment, so the same customer + reference + amount + method + type is a
  // resubmission, not a second payment. Blank references are never compared
  // (two cash instalments of the same amount are legitimate).
  const ref = payload.reference ? String(payload.reference).trim() : '';
  if (ref && !payload._allocationLeg) {
    const dup = db.prepare(
      `SELECT id FROM payments WHERE customer_id = ? AND LOWER(TRIM(reference)) = LOWER(?)
         AND payment_method = ? AND payment_type = ? AND ABS(amount - ?) < 0.005 LIMIT 1`
    ).get(payload.customer_id, ref, payload.payment_method, payload.payment_type, amount);
    if (dup) throw new Error(`A payment with reference "${ref}" for this amount is already recorded (PAY-${String(dup.id).padStart(5, '0')}). Use a different reference if this is a separate payment.`);
  }

  // An advance taken against a QUOTATION. Until the quotation becomes a booking it is the customer's earmarked advance;
  // once it is converted, money for it goes straight onto that booking (and its invoice).
  let quotation = null;
  if (payload.quotation_id) {
    quotation = db.prepare('SELECT id, quotation_number, customer_id, status, selling_price, converted_booking_id FROM quotations WHERE id = ?').get(payload.quotation_id);
    if (!quotation) throw new Error('Selected quotation does not exist.');
    if (quotation.customer_id !== payload.customer_id) throw new Error('That quotation belongs to a different customer.');
    if (isRefund) throw new Error('A refund cannot be recorded against a quotation. Refund it from the booking or from Customer Advances.');
    if (quotation.status === 'Converted' && quotation.converted_booking_id) {
      payload = { ...payload, booking_id: quotation.converted_booking_id };
    } else {
      const got = db.prepare('SELECT COALESCE(SUM(amount), 0) AS s FROM payments WHERE quotation_id = ?').get(quotation.id).s;
      if (money.gt(money.add(got, amount), quotation.selling_price)) {
        throw new Error(`The advances for ${quotation.quotation_number} would be more than its total (already received ${got}).`);
      }
      payload = { ...payload, payment_type: 'Advance', booking_id: null, invoice_id: null };
    }
  }

  // A payment taken on a booking that already has an invoice is recorded against that invoice too, so the booking,
  // the invoice, the customer ledger and Booking 360 all show the same figures whichever screen it was entered on.
  if (!payload.invoice_id && payload.booking_id) {
    const target = invoiceForBookingPayment(db, payload.booking_id, payload.customer_id, amount, isRefund);
    if (target) payload = { ...payload, invoice_id: target.id };
  }

  // Currency of this payment (invoice's, else booking's, else the account's, else the base currency). Refused when the
  // chosen account holds a different currency than what is being paid.
  const linkedInvoice = payload.invoice_id ? db.prepare('SELECT currency, booking_id FROM invoices WHERE id = ?').get(payload.invoice_id) : null;
  if (linkedInvoice && payload.booking_id && Number(linkedInvoice.booking_id) !== Number(payload.booking_id)) {
    throw new Error('The invoice does not belong to this booking.');
  }
  if (isRefund && !advanceSource && !payload.invoice_id && !payload.booking_id) {
    // Only unallocated general receipts are available here. Advances have their own allocation records.
    const free = generalReceipts(db, payload.customer_id);
    if (money.gt(amount, free)) throw new Error('Insufficient unlinked receipts. Select the paid invoice or booking. Use Customer Advances to return an unused advance.');
  }
  if (isRefund && (!!payload.account_type !== !!payload.account_id)) throw new Error('Select a refund account or clear the account type.');
  const cur = documentCurrency.forPayment(db, { invoice: linkedInvoice, bookingId: payload.booking_id, accountType: payload.account_type, accountId: payload.account_id, amount, receivedAmount: payload.received_amount });
  const currency = cur.currency;

  const tx = db.transaction(() => {
    const result = db
      .prepare(
        `INSERT INTO payments (customer_id, booking_id, invoice_id, payment_date, amount, payment_method, payment_type, reference, notes, account_type, account_id, currency, received_amount, quotation_id)
         VALUES (@customer_id, @booking_id, @invoice_id, COALESCE(@payment_date, datetime('now')), @amount, @payment_method, @payment_type, @reference, @notes, @account_type, @account_id, @currency, @received_amount, @quotation_id)`
      )
      .run({
        customer_id: payload.customer_id,
        booking_id: payload.booking_id || null,
        invoice_id: payload.invoice_id || null,
        payment_date: paymentDate,
        amount,
        payment_method: payload.payment_method,
        payment_type: payload.payment_type,
        reference: payload.reference || null,
        notes: payload.notes || null,
        account_type: payload.account_type || null,
        account_id: payload.account_id || null,
        currency,
        received_amount: cur.cross ? cur.received : null,
        quotation_id: payload.quotation_id || null
      });
    const paymentId = result.lastInsertRowid;
    if(advanceSource)db.prepare('UPDATE payments SET advance_source_id=? WHERE id=?').run(advanceSource,paymentId);
    let description = advanceSource ? 'Refund of advance #'+advanceSource+' · '+ref : quotation && !payload.booking_id ? `Advance payment — Quotation ${quotation.quotation_number}` : `${payload.payment_type} payment`;

    if (payload.invoice_id) {
      const invoice = db.prepare('SELECT * FROM invoices WHERE id = ?').get(payload.invoice_id);
      if (!invoice) throw new Error('Selected invoice does not exist.');
      if (invoice.customer_id !== payload.customer_id) throw new Error('That invoice does not belong to the selected customer.');

      if(isRefund && !ticketPayout && db.prepare('SELECT id FROM ticket_returns WHERE paid_invoice_id=? AND outstanding>0').get(invoice.id)) throw Error('Settle pending passenger refunds in Air Tickets first.');
      if(!isRefund && invoice.booking_id && db.prepare('SELECT invoice_id FROM pending_cancellation_credits WHERE invoice_id=?').get(invoice.id))throw Error('A cancellation refund is pending. Check Cancellations before collecting money.');
      if (invoice.status === 'Cancelled' && !isRefund) throw new Error('Cannot receive money on a cancelled invoice.');
      const newPaid = money.add(invoice.paid_amount, delta);
      if (isRefund && newPaid < bookingPaidSync.invoiceCredit(db, invoice.id)) throw new Error('Refund exceeds funds paid on this invoice. Credit notes are excluded.');
      if (money.gt(newPaid, invoice.total)) throw new Error('Payment amount would exceed the invoice total.');

      const newStatus = invoice.status === 'Cancelled' ? 'Cancelled' : deriveStatus(invoice.total, newPaid);
      db.prepare(
        `UPDATE invoices SET paid_amount = ?, remaining_amount = ?, status = ?, updated_at = datetime('now') WHERE id = ?`
      ).run(newPaid, invoice.status === 'Cancelled' ? 0 : money.sub(invoice.total, newPaid), newStatus, invoice.id);

      description = `${payload.payment_type} payment — Invoice ${invoice.invoice_number}`;
      bookingPaidSync.apply(db, invoice.booking_id, delta);
      ledgerService.addEntry(db, {
        entry_date: paymentDate,
        customer_id: payload.customer_id,
        description,
        invoice_id: invoice.id,
        payment_id: paymentId,
        debit: isRefund ? amount : 0,
        credit: isRefund ? 0 : amount
      });
    } else if (payload.booking_id) {
      const booking = db.prepare('SELECT * FROM bookings WHERE id = ?').get(payload.booking_id);
      if (!booking) throw new Error('Selected booking does not exist.');
      if (booking.customer_id !== payload.customer_id) throw new Error('That booking does not belong to the selected customer.');

      if (booking.status === 'Cancelled' && !isRefund) {
        // A cancelled booking only owes its cancellation charge: nothing more can be collected than what is still due on it.
        const rec = db.prepare("SELECT customer_charge FROM booking_cancellations WHERE booking_id = ? AND COALESCE(status, 'Active') = 'Active' ORDER BY id DESC LIMIT 1").get(booking.id);
        if (rec) {
          const net = db.prepare("SELECT COALESCE(SUM(CASE WHEN payment_type = 'Refund' THEN -amount ELSE amount END), 0) AS s FROM payments WHERE booking_id = @b OR invoice_id IN (SELECT id FROM invoices WHERE booking_id = @b)").get({ b: booking.id }).s;
          const stillDue = money.round2(Math.max(rec.customer_charge - money.sub(net, amount), 0));
          if (money.gt(amount, stillDue)) throw new Error(`This booking is cancelled: only the cancellation charge still due (${stillDue}) can be received on it.`);
        }
      }
      const newPaid = money.add(booking.paid_amount, delta);
      if (newPaid < 0) throw new Error('Refund amount exceeds what has been paid on this booking.');
      if (money.gt(newPaid, booking.total_price)) throw new Error('Payment amount would exceed the booking total.');

      db.prepare(`UPDATE bookings SET paid_amount = ?, remaining_amount = ?, updated_at = datetime('now') WHERE id = ?`)
        .run(newPaid, money.sub(booking.total_price, newPaid), booking.id);

      description = `${payload.payment_type} payment — Booking ${booking.booking_code}`;
      ledgerService.addEntry(db, {
        entry_date: paymentDate,
        customer_id: payload.customer_id,
        description,
        payment_id: paymentId,
        debit: isRefund ? amount : 0,
        credit: isRefund ? 0 : amount
      });
    } else {
      // General/advance payment, not yet tied to an invoice or booking.
      ledgerService.addEntry(db, {
        entry_date: paymentDate,
        customer_id: payload.customer_id,
        description,
        payment_id: paymentId,
        debit: isRefund ? amount : 0,
        credit: isRefund ? 0 : amount
      });
    }

    db.prepare(
      `INSERT INTO audit_logs (action, record_type, record_id, description) VALUES (?, 'payment', ?, ?)`
    ).run(isRefund ? 'Payment Refunded' : 'Payment Added', paymentId, description);

    accountService.postTransaction(db, {
      account_type: payload.account_type,
      account_id: payload.account_id,
      amount: cur.received,
      direction: isRefund ? 'Out' : 'In',
      transaction_type: isRefund ? 'Refund' : 'CustomerPayment',
      reference_type: 'payments',
      reference_id: paymentId,
      description,
      date: paymentDate
    });

    // An advance received after the invoice was raised goes onto the customer's open invoices, oldest first.
    // Advances tied to a booking or a quotation keep their own rules.
    if (payload.payment_type === 'Advance' && !payload.invoice_id && !payload.booking_id && !payload.quotation_id && !advanceSource) {
      const open = db.prepare(`SELECT id, remaining_amount, currency FROM invoices WHERE customer_id = ? AND status <> 'Cancelled' AND remaining_amount > 0.004
        AND (booking_id IS NULL OR booking_id NOT IN (SELECT id FROM bookings WHERE status = 'Cancelled')) ORDER BY invoice_date, id`).all(payload.customer_id);
      let left = amount;
      for (const inv of open) {
        if (currency && inv.currency && currency !== inv.currency) continue;
        const part = money.round2(Math.min(left, inv.remaining_amount));
        if (part <= 0) break;
        require('./advanceService').applyToInvoice({ paymentId, invoiceId: inv.id, amount: part, notes: 'Automatically applied when advance was received' });
        left = money.sub(left, part);
      }
    }

    return paymentId;
  });

  const id = tx();
  return { id };
}

/**
 * Voids a payment: reverses its effect on the linked invoice/booking and
 * adds an offsetting ledger entry, then removes the payment row. Payments
 * are never edited in place - editing a historical financial record quietly
 * would make the ledger untrustworthy, so a correction is always a new,
 * visible reversal.
 */
function remove(id, opts = {}) {
  const db = getDb();
  const tx = db.transaction(() => {
    const payment = db.prepare('SELECT * FROM payments WHERE id = ? FOR UPDATE').get(id);
    if (!payment) throw new Error('Payment not found.');
    if (payment.payment_type === 'Refund' && db.prepare('SELECT id FROM refunds WHERE payment_id = ?').get(id)) {
      throw new Error('Void this refund from Refunds so the linked records are reversed together.');
    }
    periodLock.assertOpen(payment.payment_date, `Payment #${id}`);

    const isRefund = payment.payment_type === 'Refund';
    const delta = isRefund ? -payment.amount : payment.amount;
    if(db.prepare("SELECT id FROM payments WHERE advance_source_id=? LIMIT 1").get(id))throw Error('This payment has an advance return history and cannot be voided.');
    if(db.prepare('SELECT id FROM advance_applications WHERE payment_id=? LIMIT 1').get(id)) throw Error('Reverse the advance allocations before voiding this payment.');
    if (!isRefund && payment.invoice_id && db.prepare('SELECT id FROM ticket_returns WHERE paid_invoice_id=?').get(payment.invoice_id)) throw Error('This invoice funds a ticket return.');
    if (payment.invoice_id) {
      const invoice = db.prepare('SELECT * FROM invoices WHERE id = ?').get(payment.invoice_id);
      if (invoice) {
        const restoredPaid = money.sub(invoice.paid_amount, delta);
        if (restoredPaid < bookingPaidSync.invoiceCredit(db, invoice.id) || money.gt(restoredPaid, invoice.total)) throw new Error('Void would invalidate the paid balance. Review refunds and credits first.');
        const newStatus = invoice.status === 'Cancelled' ? 'Cancelled' : deriveStatus(invoice.total, restoredPaid);
        db.prepare(`UPDATE invoices SET paid_amount = ?, remaining_amount = ?, status = ?, updated_at = datetime('now') WHERE id = ?`)
          .run(restoredPaid, invoice.status === 'Cancelled' ? 0 : money.sub(invoice.total, restoredPaid), newStatus, invoice.id);
        bookingPaidSync.apply(db, invoice.booking_id, -delta);
      }
    } else if (payment.booking_id) {
      const booking = db.prepare('SELECT * FROM bookings WHERE id = ?').get(payment.booking_id);
      if (booking) {
        const restoredPaid = money.sub(booking.paid_amount, delta);
        if (restoredPaid < 0 || money.gt(restoredPaid, booking.total_price)) throw new Error('Void would invalidate the booking paid balance. Review refunds first.');
        db.prepare(`UPDATE bookings SET paid_amount = ?, remaining_amount = ?, updated_at = datetime('now') WHERE id = ?`)
          .run(restoredPaid, money.sub(booking.total_price, restoredPaid), booking.id);
      }
    }

    if (!payment.invoice_id && !payment.booking_id && !isRefund && payment.payment_type !== 'Advance'
      && money.gt(payment.amount, generalReceipts(db, payment.customer_id))) {
      throw new Error('Void would leave a negative general receipt balance. Review refunds first.');
    }
    // The original ledger entry for this payment references it via
    // payment_id; detach that reference before deleting the payment row so
    // the foreign key doesn't block the delete. The entry itself stays
    // (it's the historical record of what happened), it just stops
    // pointing at a payment row that no longer exists.
    db.prepare('UPDATE ledger_entries SET payment_id = NULL WHERE payment_id = ?').run(id);

    // Offsetting ledger entry: opposite of what the original payment did.
    ledgerService.addEntry(db, {
      customer_id: payment.customer_id,
      entry_date: opts.cancellationCorrection ? payment.payment_date : null,
      description: `Payment #${id} voided`,
      invoice_id: payment.invoice_id,
      debit: isRefund ? 0 : payment.amount,
      credit: isRefund ? payment.amount : 0
    });

    voidArchive.archive(db, 'payment', payment, { reason: opts.reason, userId: opts.userId, partyId: payment.customer_id });
    db.prepare('DELETE FROM payments WHERE id = ?').run(id);
    db.prepare(
      `INSERT INTO audit_logs (action, record_type, record_id, description) VALUES ('Payment Voided', 'payment', ?, ?)`
    ).run(id, `Payment #${id} voided`);

    accountService.postTransaction(db, {
      account_type: payment.account_type,
      account_id: payment.account_id,
      amount: payment.received_amount || payment.amount,
      direction: isRefund ? 'In' : 'Out',
      date: opts.cancellationCorrection ? payment.payment_date : null,
      transaction_type: 'Reversal',
      reference_type: 'payments',
      reference_id: id,
      description: `Payment #${id} voided`
    });
  });
  tx();

  return { success: true };
}

function listByBooking(bookingId) {
  const db = getDb();
  return db
    .prepare(
      `SELECT p.*, c.full_name AS customer_name FROM payments p JOIN customers c ON c.id = p.customer_id
       WHERE p.booking_id = ? ORDER BY p.created_at DESC`
    )
    .all(bookingId);
}

/**
 * One cheque / transfer that settles SEVERAL invoices of the same customer. It is saved as one ordinary payment per
 * invoice (so every ledger, receipt and report keeps working) inside a single transaction: either every invoice is
 * paid or none is. The shared reference is checked once for the whole cheque, not per leg.
 * allocations: [{ invoice_id, amount }]
 */
function createAllocated(payload) {
  assertCompatible(payload.account_type,payload.payment_method);
  if (!payload.payment_method) payload={...payload,payment_method:accountMethod(payload.account_type)};
  const db = getDb();
  const allocs = Array.isArray(payload.allocations) ? payload.allocations : [];
  if (allocs.length === 0) throw new Error('Add at least one invoice to allocate this payment to.');
  if (!payload.customer_id) throw new Error('Please select a customer.');
  const seen = new Set();
  for (const a of allocs) {
    if (!a.invoice_id) throw new Error('Every allocation needs an invoice.');
    if (seen.has(Number(a.invoice_id))) throw new Error('An invoice can only appear once in an allocation.');
    seen.add(Number(a.invoice_id));
    if (!(money.round2(a.amount) > 0)) throw new Error('Every allocated amount must be greater than zero.');
  }
  const ref = payload.reference ? String(payload.reference).trim() : '';
  if (ref) {
    const dup = db.prepare(
      'SELECT id FROM payments WHERE customer_id = ? AND LOWER(TRIM(reference)) = LOWER(?) AND payment_method = ? LIMIT 1'
    ).get(payload.customer_id, ref, payload.payment_method);
    if (dup) throw new Error(`Reference "${ref}" is already recorded (PAY-${String(dup.id).padStart(5, '0')}). Use a different reference if this is a separate payment.`);
  }
  const total = money.round2(allocs.reduce((s, a) => s + money.round2(a.amount), 0));
  const tx = db.transaction(() => {
    const ids = [];
    for (const a of allocs) {
      const inv = db.prepare('SELECT customer_id, remaining_amount, invoice_number FROM invoices WHERE id = ?').get(a.invoice_id);
      if (!inv) throw new Error('One of the selected invoices does not exist.');
      if (inv.customer_id !== Number(payload.customer_id)) throw new Error(`Invoice ${inv.invoice_number} belongs to a different customer.`);
      const amt = money.round2(a.amount);
      const r = create({
        customer_id: payload.customer_id, invoice_id: a.invoice_id, amount: amt,
        payment_method: payload.payment_method, payment_type: money.eq(amt, inv.remaining_amount) ? 'Full' : 'Partial',
        payment_date: payload.payment_date, reference: ref || null,
        notes: `Part of one payment of ${total} across ${allocs.length} invoice${allocs.length === 1 ? '' : 's'}${payload.notes ? ' - ' + payload.notes : ''}`,
        account_type: payload.account_type, account_id: payload.account_id, _allocationLeg: true
      });
      ids.push(r.id);
    }
    return ids;
  });
  const ids = tx();
  return { ids, total, count: ids.length };
}

module.exports = { PAYMENT_METHODS, PAYMENT_TYPES, list, listByBooking, get, create, createAllocated, remove };
