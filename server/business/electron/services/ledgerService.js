const { getDb } = require('../../src/database/db');
const { prep } = require('./stmtCache');
const money = require('./money');

/**
 * Appends one ledger row and returns the new running balance. Takes `db`
 * so callers can run this inside their own transaction (invoice creation,
 * payment recording, etc.) rather than opening a nested one.
 *
 * running_balance is what the customer currently owes the agency:
 * a debit (an invoice being raised) increases it, a credit (a payment
 * received) decreases it. A refund is modeled as a debit - it increases
 * the balance owed again, since money already counted as received is
 * being given back.
 */
function addEntry(db, { customer_id, description, invoice_id, payment_id, debit = 0, credit = 0, entry_date = null }) {
  const last = db
    .prepare('SELECT running_balance FROM ledger_entries WHERE customer_id = ? ORDER BY id DESC LIMIT 1')
    .get(customer_id);
  const prevBalance = last ? last.running_balance : 0;
  const runningBalance = money.round2(Number(prevBalance) + Number(debit || 0) - Number(credit || 0));

  prep(db, 
    `INSERT INTO ledger_entries (customer_id, description, invoice_id, payment_id, debit, credit, running_balance, entry_date)
     VALUES (?, ?, ?, ?, ?, ?, ?, COALESCE(?, datetime('now')))`
  ).run(customer_id, description, invoice_id || null, payment_id || null, debit || 0, credit || 0, runningBalance, entry_date);

  return runningBalance;
}

function list(customerId) {
  // The dossier and the printable statement share chronological balances.
  return filteredView(customerId).entries.map(({payment_reference,payment_method,booking_id,txn_type,...entry})=>entry);
}

const TXN_TYPE_SQL = `
  CASE
    WHEN LOWER(l.description) LIKE '%voided%' OR LOWER(l.description) LIKE '% cancelled' OR l.description LIKE 'Invoice adjustment %' THEN 'Adjustment'
    WHEN l.description LIKE 'Credit note %' THEN 'Credit note'
    WHEN l.payment_id IS NULL AND (
      l.description LIKE 'Partial payment — Invoice %' OR l.description LIKE 'Full payment — Invoice %'
      OR l.description LIKE 'Advance payment — Invoice %' OR l.description LIKE 'Refund payment — Invoice %'
      OR l.description LIKE 'Recovered Paid Amount - Invoice %'
    ) THEN 'Reversed payment'
    WHEN l.description LIKE 'Opening balance%' THEN 'Opening balance'
    WHEN l.invoice_id IS NOT NULL AND l.payment_id IS NULL THEN 'Invoice'
    WHEN p.payment_type IS NOT NULL THEN p.payment_type
    ELSE 'Other'
  END`;

/**
 * The professional ledger view (master prompt section 17): filterable by date
 * range, booking, invoice, payment and transaction type, with an opening
 * balance computed as the running balance just before the filtered range
 * starts (0 if the range starts at the very first entry), plus total debit,
 * total credit and closing balance for the filtered rows.
 */
function filteredView(customerId, opts = {}) {
  const db = getDb();
  const { dateFrom = '', dateTo = '', bookingId = null, invoiceId = null, paymentId = null, transactionType = 'All' } = opts;

  const base = `
    WITH classified AS (
      SELECT l.*, i.invoice_number, COALESCE(i.booking_id, p.booking_id) AS booking_id,
             p.reference AS payment_reference, p.payment_method, ${TXN_TYPE_SQL} AS txn_type
      FROM ledger_entries l
      LEFT JOIN invoices i ON i.id = l.invoice_id
      LEFT JOIN payments p ON p.id = l.payment_id
      WHERE l.customer_id = @customerId
      UNION ALL
      SELECT 3000000000+p.invoice_id+CASE WHEN p.cancellation_id<0 THEN 1000000000-p.cancellation_id ELSE 0 END,p.customer_id,p.cancel_date,COALESCE((SELECT 'Pending ticket refund · '||tr.ticket_no||' · '||tr.passenger_name FROM ticket_returns tr WHERE tr.id=-p.cancellation_id),'Cancellation credit pending refund · '||p.invoice_number),
             p.invoice_id,NULL,0,p.amount,0,p.cancel_date,p.invoice_number,p.booking_id,NULL,NULL,'Cancellation credit'
        FROM pending_cancellation_credits p WHERE p.customer_id=@customerId
    )`;

  const where = [];
  const params = { customerId };
  if (bookingId) { where.push('booking_id = @bookingId'); params.bookingId = Number(bookingId); }
  if (invoiceId) { where.push('invoice_id = @invoiceId'); params.invoiceId = Number(invoiceId); }
  if (paymentId) { where.push('payment_id = @paymentId'); params.paymentId = Number(paymentId); }
  if (transactionType && transactionType !== 'All') { where.push('txn_type = @txnType'); params.txnType = transactionType; }
  return require('./ledgerWindow')(db, base, where, params, dateFrom, dateTo);
}

function transactionTypes(customerId) {
  const db = getDb();
  return prep(db, 
    `WITH classified AS (
       SELECT ${TXN_TYPE_SQL} AS txn_type FROM ledger_entries l
       LEFT JOIN invoices i ON i.id = l.invoice_id
       LEFT JOIN payments p ON p.id = l.payment_id
       WHERE l.customer_id = ?
       UNION ALL SELECT 'Cancellation credit' FROM pending_cancellation_credits WHERE customer_id=?
     ) SELECT DISTINCT txn_type FROM classified ORDER BY txn_type`
  ).all(customerId,customerId).map((r) => r.txn_type);
}

function getBalance(customerId) {
  const db = getDb();
  const last = db
    .prepare('SELECT running_balance FROM ledger_entries WHERE customer_id = ? ORDER BY id DESC LIMIT 1')
    .get(customerId);
  const pending=db.prepare('SELECT COALESCE(SUM(amount),0) AS n FROM pending_cancellation_credits WHERE customer_id=?').get(customerId);
  return money.sub(last?.running_balance||0,pending.n);
}

module.exports = { addEntry, list, filteredView, transactionTypes, getBalance };
