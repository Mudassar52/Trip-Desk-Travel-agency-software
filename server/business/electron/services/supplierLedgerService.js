const { getDb } = require('../../src/database/db');
const money = require('./money');

/**
 * Mirrors ledgerService.js (customer ledger) for suppliers. running_balance
 * is what the agency currently owes the supplier: a debit (a supplier
 * invoice/cost being recorded) increases it, a credit (a payment made to
 * the supplier) decreases it.
 */
function addEntry(db, { supplier_id, description, supplier_invoice_id, supplier_payment_id, debit = 0, credit = 0, entry_date = null }) {
  const last = db
    .prepare('SELECT running_balance FROM supplier_ledger_entries WHERE supplier_id = ? ORDER BY id DESC LIMIT 1')
    .get(supplier_id);
  const prevBalance = last ? last.running_balance : 0;
  const runningBalance = money.round2(Number(prevBalance) + Number(debit || 0) - Number(credit || 0));

  db.prepare(
    `INSERT INTO supplier_ledger_entries (supplier_id, description, supplier_invoice_id, supplier_payment_id, debit, credit, running_balance, entry_date)
     VALUES (?, ?, ?, ?, ?, ?, ?, COALESCE(?, datetime('now')))`
  ).run(supplier_id, description, supplier_invoice_id || null, supplier_payment_id || null, debit || 0, credit || 0, runningBalance, entry_date);

  return runningBalance;
}

function list(supplierId) {
  // The dossier and the printable statement share chronological balances.
  return filteredView(supplierId).entries.map(({payment_reference,payment_method,booking_id,txn_type,...entry})=>entry);
}

function getBalance(supplierId) {
  const db = getDb();
  const last = db
    .prepare('SELECT running_balance FROM supplier_ledger_entries WHERE supplier_id = ? ORDER BY id DESC LIMIT 1')
    .get(supplierId);
  const open=db.prepare('SELECT COALESCE(SUM(refund_due-refund_received),0) AS n FROM cancellation_recoveries WHERE supplier_id=?').get(supplierId);
  if (last) return money.sub(last.running_balance,open.n);
  const supplier = db.prepare('SELECT opening_balance FROM suppliers WHERE id = ?').get(supplierId);
  return money.sub(supplier?.opening_balance||0,open.n);
}

const TXN_TYPE_SQL = `
  CASE
    WHEN LOWER(l.description) LIKE '%voided%' OR LOWER(l.description) LIKE '% cancelled' OR l.description LIKE 'Invoice adjustment %' THEN 'Adjustment'
    WHEN l.description LIKE 'Credit note %' THEN 'Credit note'
    WHEN l.supplier_payment_id IS NULL AND l.description LIKE 'Payment — Supplier Invoice %' THEN 'Reversed payment'
    WHEN l.description LIKE 'Opening balance%' THEN 'Opening balance'
    WHEN l.supplier_invoice_id IS NOT NULL AND l.supplier_payment_id IS NULL THEN 'Invoice'
    WHEN l.description LIKE 'Supplier advance returned %' THEN 'Advance returned'
    WHEN sp.id IS NOT NULL AND sp.supplier_invoice_id IS NULL THEN 'Advance'
    WHEN sp.id IS NOT NULL THEN 'Payment'
    ELSE 'Other'
  END`;

/** Mirrors ledgerService.filteredView for suppliers (master prompt section 17 style filters). */
function filteredView(supplierId, opts = {}) {
  const db = getDb();
  const { dateFrom = '', dateTo = '', bookingId = null, invoiceId = null, paymentId = null, transactionType = 'All' } = opts;

  const base = `
    WITH classified AS (
      SELECT l.*, si.invoice_number, COALESCE(si.booking_id, sp.booking_id) AS booking_id,
             sp.reference AS payment_reference, sp.payment_method, ${TXN_TYPE_SQL} AS txn_type
      FROM supplier_ledger_entries l
      LEFT JOIN supplier_invoices si ON si.id = l.supplier_invoice_id
      LEFT JOIN supplier_payments sp ON sp.id = l.supplier_payment_id
      WHERE l.supplier_id = @supplierId
      UNION ALL
      SELECT 3000000000+s.id,s.supplier_id,s.cancel_date,COALESCE((SELECT 'Refund due · '||st.notes FROM supplier_cancellation_settlements st WHERE st.id=s.id AND st.ticket_event_id IS NOT NULL),'Refund due on cancelled booking #'||s.booking_id),
             NULL,NULL,0,s.refund_due,0,s.cancel_date,NULL,s.booking_id,'SET-'||s.id,NULL,'Refund due'
        FROM cancellation_recoveries s WHERE s.supplier_id=@supplierId
      UNION ALL
      SELECT 6000000000+r.id,r.supplier_id,r.receipt_date,COALESCE((SELECT 'Received · '||st.notes FROM supplier_cancellation_settlements st WHERE st.id=r.settlement_id AND st.ticket_event_id IS NOT NULL),'Refund received on cancelled booking #'||r.booking_id),
             NULL,NULL,r.amount,0,0,r.receipt_date,NULL,r.booking_id,r.reference,r.payment_method,'Refund received'
        FROM supplier_refund_receipts r JOIN cancellation_recoveries s ON s.id=r.settlement_id
        WHERE r.status='Active' AND r.supplier_id=@supplierId
    )`;

  const where = [];
  const params = { supplierId };
  if (bookingId) { where.push('booking_id = @bookingId'); params.bookingId = Number(bookingId); }
  if (invoiceId) { where.push('supplier_invoice_id = @invoiceId'); params.invoiceId = Number(invoiceId); }
  if (paymentId) { where.push('supplier_payment_id = @paymentId'); params.paymentId = Number(paymentId); }
  if (transactionType && transactionType !== 'All') { where.push('txn_type = @txnType'); params.txnType = transactionType; }
  return require('./ledgerWindow')(db, base, where, params, dateFrom, dateTo);
}

function transactionTypes(supplierId) {
  const db = getDb();
  return db.prepare(
    `WITH classified AS (
       SELECT ${TXN_TYPE_SQL} AS txn_type FROM supplier_ledger_entries l
       LEFT JOIN supplier_invoices si ON si.id = l.supplier_invoice_id
       LEFT JOIN supplier_payments sp ON sp.id = l.supplier_payment_id
       WHERE l.supplier_id = ?
       UNION ALL SELECT 'Refund due' FROM cancellation_recoveries WHERE supplier_id=?
       UNION ALL SELECT 'Refund received' FROM cancellation_recoveries WHERE supplier_id=? AND refund_received>0
     ) SELECT DISTINCT txn_type FROM classified ORDER BY txn_type`
  ).all(supplierId,supplierId,supplierId).map((r) => r.txn_type);
}

module.exports = { addEntry, list, filteredView, transactionTypes, getBalance };
