const {standard:accountMethod,assertCompatible}=require('./paymentMethod');
const { getDb } = require('../../src/database/db');
const money = require('./money');
const voidArchive = require('./voidArchive');
const periodLock = require('./periodLockService');
const documentCurrency = require('./documentCurrency');
const supplierLedgerService = require('./supplierLedgerService');
const accountService = require('./accountService');
const { deriveStatus } = require('./supplierInvoiceService');
const { assertRecordExists, assertValidDate } = require('./validation');

const PAYMENT_METHODS = ['Bank Transfer', 'Cash', 'Card', 'Cheque', 'Other'];

function validate(payload) {
  if (!payload.supplier_id) throw new Error('A supplier must be selected.');
  if (!(Number(payload.amount) > 0)) throw new Error('Amount must be greater than zero.');
  assertRecordExists('bookings', payload.booking_id, 'booking');
  assertValidDate(payload.payment_date, 'Payment date');
}


function list({ mismatchesOnly = false, includeReturns = false, supplierId = null, page = 1, pageSize = 25 } = {}) {
  const db = getDb();
  const conditions = [];
  if (mismatchesOnly===true) conditions.push(require('./paymentMethod').conflictFilter('sp'));
  const params = {};
  if (supplierId) {
    conditions.push('sp.supplier_id = @supplierId');
    params.supplierId = supplierId;
  }
  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';

  // Only the register opts in. Existing disbursement reports keep their original semantics.
  const withReturns = includeReturns === true;
  const source = withReturns ? `(
    SELECT id, supplier_id, booking_id, supplier_invoice_id, payment_date, amount, payment_method,
           reference, created_at, NULL::integer AS advance_source_id, NULL::integer AS settlement_id, account_type,account_id FROM supplier_payments
    UNION ALL
    SELECT -id, supplier_id, NULL, NULL, receipt_date, amount,
           CASE WHEN account_type='Cash' THEN 'Cash' ELSE 'Bank Transfer' END,
           reference, to_char(created_at AT TIME ZONE 'UTC','YYYY-MM-DD HH24:MI:SS.US'), supplier_payment_id, NULL, account_type,account_id
      FROM supplier_advance_returns WHERE status='Active'
    UNION ALL
    SELECT -id, supplier_id, booking_id, NULL, receipt_date, amount, payment_method,
           reference, created_at, NULL, settlement_id, account_type,account_id
      FROM supplier_refund_receipts WHERE status='Active'
  )` : 'supplier_payments';
  const total = db.prepare(`SELECT COUNT(*) AS c FROM ${source} sp ${where}`).get(params).c;
  const offset = (Math.max(1, page) - 1) * pageSize;
  const rows = db
    .prepare(
      `SELECT sp.*, EXISTS(SELECT 1 FROM supplier_advance_returns ar WHERE ar.supplier_payment_id=sp.id) AS has_return_history, (SELECT COALESCE(SUM(a.amount),0) FROM supplier_advance_applications a WHERE a.supplier_payment_id=sp.id) AS advance_used,
        (SELECT json_agg(json_build_object('number',inv.invoice_number,'amount',a.amount) ORDER BY a.id)
           FROM supplier_advance_applications a JOIN supplier_invoices inv ON inv.id=a.supplier_invoice_id
          WHERE a.supplier_payment_id=sp.id) AS allocations, (SELECT COALESCE(SUM(amount),0) FROM supplier_advance_returns WHERE status='Active' AND supplier_payment_id=sp.id) AS advance_returned, s.name AS supplier_name, si.invoice_number, b.booking_code
       FROM ${source} sp
       JOIN suppliers s ON s.id = sp.supplier_id
       LEFT JOIN supplier_invoices si ON si.id = sp.supplier_invoice_id
       LEFT JOIN bookings b ON b.id = sp.booking_id
       ${where}
       ORDER BY sp.created_at DESC, ${withReturns?'sp.settlement_id DESC NULLS LAST, ':''}sp.id DESC LIMIT @limit OFFSET @offset`
    )
    .all({ ...params, limit: pageSize, offset });

  for(const row of rows){
    if(row.advance_source_id || row.settlement_id){
      row.id=(row.settlement_id?'SREF-':'SRET-')+String(-row.id).padStart(5,'0');
      row.incoming=true;
    }
  }
  return { rows, total, page, pageSize };
}

function create(payload) {
  assertCompatible(payload.account_type,payload.payment_method);
  if (!payload.payment_method) payload={...payload,payment_method:accountMethod(payload.account_type)};
  validate(payload);
  const db = getDb();
  if(payload.supplier_invoice_id){
    const target=db.prepare('SELECT booking_id,supplier_id FROM supplier_invoices WHERE id=?').get(payload.supplier_invoice_id);
    if(!target || target.supplier_id!==Number(payload.supplier_id))throw Error('Choose a valid bill for this supplier.');
    if(payload.booking_id && Number(payload.booking_id)!==target.booking_id)throw Error('Payment booking must match the bill.');
    payload={...payload,booking_id:target.booking_id};
  }
  const supplier = db.prepare('SELECT id, currency FROM suppliers WHERE id = ?').get(payload.supplier_id);
  if (!supplier) throw new Error('Selected supplier does not exist.');
  const paymentDate = require('./dateUtil').resolvePaymentDate(getDb(), payload.payment_date);
  periodLock.assertOpen(paymentDate, 'This supplier payment');

  const amount = money.round2(payload.amount);
  if(amount<=0)throw Error('Amount must be at least 0.01.');
  if(!!payload.account_type!==!!payload.account_id)throw Error('Choose a payment account or clear the account type.');

  const currency = documentCurrency.baseCurrency(db);

  // Double-payment guard: same supplier + reference + amount + method is a resubmission.
  const ref = payload.reference ? String(payload.reference).trim() : '';
  if (ref) {
    const dup = db.prepare(
      `SELECT id FROM supplier_payments WHERE supplier_id = ? AND LOWER(TRIM(reference)) = LOWER(?)
         AND payment_method = ? AND ABS(amount - ?) < 0.005 LIMIT 1`
    ).get(payload.supplier_id, ref, payload.payment_method, amount);
    if (dup) throw new Error(`A payment to this supplier with reference "${ref}" for this amount is already recorded (SPAY-${String(dup.id).padStart(5, '0')}). Use a different reference if this is a separate payment.`);
  }

  const tx = db.transaction(() => {
    const result = db
      .prepare(
        `INSERT INTO supplier_payments
          (supplier_id, booking_id, supplier_invoice_id, payment_date, amount, currency, payment_method, account_type, account_id, reference, notes, account_amount)
         VALUES (@supplier_id, @booking_id, @supplier_invoice_id, COALESCE(@payment_date, datetime('now')), @amount, @currency, @payment_method, @account_type, @account_id, @reference, @notes, @account_amount)`
      )
      .run({
        payment_date: paymentDate,
        supplier_id: payload.supplier_id,
        booking_id: payload.booking_id || null,
        supplier_invoice_id: payload.supplier_invoice_id || null,
        amount,
        currency,
        payment_method: payload.payment_method || 'Bank Transfer',
        account_type: payload.account_type || null,
        account_id: payload.account_id || null,
        reference: payload.reference || null,
        notes: payload.notes || null,
        account_amount: null
      });
    const paymentId = result.lastInsertRowid;
    let description = `Payment to supplier`;

    if (payload.supplier_invoice_id) {
      const invoice = db.prepare('SELECT * FROM supplier_invoices WHERE id = ?').get(payload.supplier_invoice_id);
      if (!invoice) throw new Error('Selected supplier invoice does not exist.');
      if (invoice.supplier_id !== payload.supplier_id) throw new Error('That invoice does not belong to the selected supplier.');

      const newPaid = money.add(invoice.paid_amount, amount);
      if (money.gt(newPaid, invoice.total)) throw new Error('Payment amount would exceed the invoice total.');

      db.prepare(
        `UPDATE supplier_invoices SET paid_amount = ?, remaining_amount = ?, status = ?, updated_at = datetime('now') WHERE id = ?`
      ).run(newPaid, money.sub(invoice.total, newPaid), deriveStatus(invoice.total, newPaid, invoice.due_date), invoice.id);

      description = `Payment — Supplier Invoice ${invoice.invoice_number}`;
    }

    supplierLedgerService.addEntry(db, {
      supplier_id: payload.supplier_id,
      description,
      supplier_invoice_id: payload.supplier_invoice_id || null,
      supplier_payment_id: paymentId,
      credit: amount,
      entry_date: paymentDate
    });

    accountService.postTransaction(db, {
      account_type: payload.account_type,
      account_id: payload.account_id,
      amount,
      direction: 'Out',
      transaction_type: 'SupplierPayment',
      reference_type: 'supplier_payments',
      reference_id: paymentId,
      description,
      date: paymentDate
    });
    db.prepare(
      `INSERT INTO audit_logs (action, record_type, record_id, description) VALUES ('Supplier Payment Added', 'supplier_payment', ?, ?)`
    ).run(paymentId, description);

    return paymentId;
  });

  return { id: tx() };
}

function remove(id, opts = {}) {
  const db = getDb();
  const tx = db.transaction(() => {
    const payment = db.prepare('SELECT * FROM supplier_payments WHERE id = ? FOR UPDATE').get(id);
    if (!payment) throw new Error('Supplier payment not found.');
    periodLock.assertOpen(payment.payment_date, `Supplier payment #${id}`);
    if(db.prepare("SELECT id FROM supplier_advance_returns WHERE supplier_payment_id=? LIMIT 1").get(id))throw Error('This payment has an advance return history and cannot be voided.');
    if(db.prepare('SELECT id FROM supplier_advance_applications WHERE supplier_payment_id=? LIMIT 1').get(id)) throw Error('Reverse the advance allocations before voiding this payment.');
    if(payment.supplier_invoice_id && db.prepare('SELECT id FROM ticket_returns WHERE paid_bill_id=?').get(payment.supplier_invoice_id)) throw Error('This bill funds a ticket return.');
    if (payment.supplier_invoice_id) {
      const invoice = db.prepare('SELECT * FROM supplier_invoices WHERE id = ?').get(payment.supplier_invoice_id);
      if (invoice) {
        const restoredPaid = money.sub(invoice.paid_amount, payment.amount);
        db.prepare(
          `UPDATE supplier_invoices SET paid_amount = ?, remaining_amount = ?, status = ?, updated_at = datetime('now') WHERE id = ?`
        ).run(restoredPaid, money.sub(invoice.total, restoredPaid), deriveStatus(invoice.total, restoredPaid, invoice.due_date), invoice.id);
      }
    }

    db.prepare('UPDATE supplier_ledger_entries SET supplier_payment_id = NULL WHERE supplier_payment_id = ?').run(id);

    supplierLedgerService.addEntry(db, {
      supplier_id: payment.supplier_id,
      description: `Supplier payment #${id} voided`,
      supplier_invoice_id: payment.supplier_invoice_id,
      debit: payment.amount
    });

    accountService.postTransaction(db, {
      account_type: payment.account_type,
      account_id: payment.account_id,
      amount: payment.account_amount || payment.amount,
      direction: 'In',
      transaction_type: 'Reversal',
      reference_type: 'supplier_payments',
      reference_id: id,
      description: `Supplier payment #${id} voided`
    });

    voidArchive.archive(db, 'supplier_payment', payment, { reason: opts.reason, userId: opts.userId, partyId: payment.supplier_id });
    db.prepare('DELETE FROM supplier_payments WHERE id = ?').run(id);
    db.prepare(
      `INSERT INTO audit_logs (action, record_type, record_id, description) VALUES ('Supplier Payment Voided', 'supplier_payment', ?, ?)`
    ).run(id, `Supplier payment #${id} voided`);
  });
  tx();

  return { success: true };
}

module.exports = { PAYMENT_METHODS, list, create, remove };
