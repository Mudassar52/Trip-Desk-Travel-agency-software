const { getDb } = require('../../src/database/db');
const money = require('./money');
const periodLock = require('./periodLockService');
const ledgerService = require('./ledgerService');
const supplierLedgerService = require('./supplierLedgerService');
const bookingPaidSync = require('./bookingPaidSync');
const invoiceService = require('./invoiceService');
const supplierInvoiceService = require('./supplierInvoiceService');

/**
 * CREDIT NOTE (customer): reduces what the customer owes on ONE invoice, without cancelling it. It settles part of the
 * invoice (like a payment that is not cash), adds a credit to the customer ledger, and in the General Ledger reverses
 * Sales (and Tax, pro rata) against Accounts Receivable. It cannot exceed the invoice's remaining balance: if the
 * invoice is already paid, refund the payment first.
 * DEBIT NOTE (customer): an extra charge on an earlier invoice. It creates a normal linked invoice, so the ledger,
 * aging and General Ledger all treat it like any other sale.
 * SUPPLIER CREDIT NOTE: a supplier (airline, hotel) reduces a bill: lowers the payable, credits cost.
 * Notes are never deleted; voiding keeps the row with a reason, who and when.
 */
const PREFIX = { customerCredit: 'CN', customerDebit: 'DN', supplierCredit: 'SCN' };
const fmt = (p, id) => `${p}-${String(id).padStart(5, '0')}`;
const log = (db, action, id, text, userId) =>
  db.prepare("INSERT INTO audit_logs (user_id, action, record_type, record_id, description) VALUES (?, ?, 'credit_note', ?, ?)").run(userId || null, action, id, text);

function checkCommon(payload) {
  const amount = money.round2(payload.amount);
  if (!(amount > 0)) throw new Error('Amount must be greater than zero.');
  if (!payload.reason || !String(payload.reason).trim()) throw new Error('A reason is required.');
  if (payload.note_date && !/^\d{4}-\d{2}-\d{2}/.test(String(payload.note_date))) throw new Error('Date must look like YYYY-MM-DD.');
  return amount;
}
const dateOf = (db, d) => (d ? String(d).slice(0, 10) : db.prepare("SELECT date('now') AS d").get().d);

function createCustomerCredit(payload, userId = null, cancellationCredit = false) {
  const amount = checkCommon(payload);
  const db = getDb();
  const inv = db.prepare('SELECT * FROM invoices WHERE id = ?').get(payload.invoice_id);
  if (!inv) throw new Error('Invoice not found.');
  if (inv.status === 'Cancelled') throw new Error('This invoice is cancelled; a credit note cannot be issued against it.');
  if (money.gt(amount, inv.remaining_amount)) {
    throw new Error(`Credit note (${amount}) is more than the unpaid balance of this invoice (${inv.remaining_amount}). If the customer already paid, refund the payment first.`);
  }
  const date = dateOf(db, payload.note_date);
  periodLock.assertOpen(date, 'This credit note');
  const tax = inv.total > 0 ? money.round2(amount * Math.min(Number(inv.tax || 0), inv.total) / inv.total) : 0;

  const tx = db.transaction(() => {
    const id = db.prepare(
      `INSERT INTO credit_notes (note_type, party_type, customer_id, invoice_id, note_date, amount, tax_amount, currency, reason, created_by)
       VALUES ('Credit', 'customer', ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(inv.customer_id, inv.id, date, amount, tax, inv.currency || null, String(payload.reason).trim(), userId).lastInsertRowid;
    const number = fmt(PREFIX.customerCredit, id);
    db.prepare('UPDATE credit_notes SET note_number = ? WHERE id = ?').run(number, id);
    const paid = money.add(inv.paid_amount, amount);
    db.prepare("UPDATE invoices SET paid_amount = ?, remaining_amount = ?, status = ?, updated_at = datetime('now') WHERE id = ?")
      .run(paid, money.sub(inv.total, paid), invoiceService.deriveStatus(inv.total, paid), inv.id);
    ledgerService.addEntry(db, { entry_date:cancellationCredit?date:null,customer_id: inv.customer_id, invoice_id: inv.id, description: `Credit note ${number} against ${inv.invoice_number}: ${String(payload.reason).trim()}`, credit: amount });
    bookingPaidSync.apply(db, inv.booking_id, amount);
    log(db, 'Credit Note Created', id, `${number} for ${amount} against invoice ${inv.invoice_number}`, userId);
    return { id, note_number: number };
  });
  return tx();
}

function createCustomerDebit(payload, userId = null) {
  const amount = checkCommon(payload);
  const db = getDb();
  const inv = db.prepare('SELECT * FROM invoices WHERE id = ?').get(payload.invoice_id);
  if (!inv) throw new Error('Invoice not found.');
  const date = dateOf(db, payload.note_date);
  periodLock.assertOpen(date, 'This debit note');
  // Reuse the normal invoice path so ledger, aging and the General Ledger need no special case.
  const created = invoiceService.create({
    auto_apply_advances:false,
    customer_id: inv.customer_id, booking_id: inv.booking_id || null, invoice_date: date,
    currency: inv.currency || undefined,
    notes: `Debit note for invoice ${inv.invoice_number}`,
    items: [{ description: `Debit note: ${String(payload.reason).trim()} (re ${inv.invoice_number})`, quantity: 1, unit_price: amount }]
  });
  const tx = db.transaction(() => {
    const id = db.prepare(
      `INSERT INTO credit_notes (note_type, party_type, customer_id, invoice_id, generated_invoice_id, note_date, amount, currency, reason, created_by)
       VALUES ('Debit', 'customer', ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(inv.customer_id, inv.id, created.id, date, amount, inv.currency || null, String(payload.reason).trim(), userId).lastInsertRowid;
    const number = fmt(PREFIX.customerDebit, id);
    db.prepare('UPDATE credit_notes SET note_number = ? WHERE id = ?').run(number, id);
    log(db, 'Debit Note Created', id, `${number} for ${amount} against invoice ${inv.invoice_number} (new invoice ${created.invoiceNumber})`, userId);
    return { id, note_number: number, invoice_id: created.id, invoice_number: created.invoiceNumber };
  });
  return tx();
}

function createSupplierCredit(payload, userId = null) {
  const amount = checkCommon(payload);
  const db = getDb();
  const bill = db.prepare('SELECT * FROM supplier_invoices WHERE id = ?').get(payload.supplier_invoice_id);
  if (!bill) throw new Error('Supplier bill not found.');
  if (money.gt(amount, bill.remaining_amount)) {
    throw new Error(`Credit note (${amount}) is more than the unpaid balance of this bill (${bill.remaining_amount}). If it was already paid, record the supplier's refund instead.`);
  }
  const date = dateOf(db, payload.note_date);
  periodLock.assertOpen(date, 'This supplier credit note');
  const tax = bill.total > 0 ? money.round2(amount * Math.min(Number(bill.tax || 0), bill.total) / bill.total) : 0;

  const tx = db.transaction(() => {
    const id = db.prepare(
      `INSERT INTO credit_notes (note_type, party_type, supplier_id, supplier_invoice_id, note_date, amount, tax_amount, currency, reason, created_by)
       VALUES ('Credit', 'supplier', ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(bill.supplier_id, bill.id, date, amount, tax, bill.currency || null, String(payload.reason).trim(), userId).lastInsertRowid;
    const number = fmt(PREFIX.supplierCredit, id);
    db.prepare('UPDATE credit_notes SET note_number = ? WHERE id = ?').run(number, id);
    const paid = money.add(bill.paid_amount, amount);
    db.prepare("UPDATE supplier_invoices SET paid_amount = ?, remaining_amount = ?, status = ?, updated_at = datetime('now') WHERE id = ?")
      .run(paid, money.sub(bill.total, paid), supplierInvoiceService.deriveStatus(bill.total, paid, bill.due_date), bill.id);
    supplierLedgerService.addEntry(db, { supplier_id: bill.supplier_id, supplier_invoice_id: bill.id, description: `Credit note ${number} on ${bill.invoice_number}: ${String(payload.reason).trim()}`, credit: amount });
    log(db, 'Supplier Credit Note Created', id, `${number} for ${amount} on supplier bill ${bill.invoice_number}`, userId);
    return { id, note_number: number };
  });
  return tx();
}

function voidNote(id, { reason = null, userId = null, restoring = false, payoutCorrection = false } = {}) {
  const db = getDb();
  const n = db.prepare('SELECT * FROM credit_notes WHERE id = ?').get(id);
  if (!n) throw new Error('Note not found.');
  if (n.status === 'Voided') throw new Error('This note is already voided.');
  if (!payoutCorrection && db.prepare('SELECT id FROM refunds WHERE ticket_credit_id=?').get(id)) throw Error('Void the ticket payout in Refunds instead.');
  if (!restoring && db.prepare('SELECT id FROM cancellation_credit_notes WHERE credit_note_id = ?').get(id)) {
    throw new Error('Reverse the booking cancellation first to undo this credit note.');
  }
  periodLock.assertOpen(n.note_date, `Note ${n.note_number}`);
  const tx = db.transaction(() => {
    if (n.party_type === 'customer' && n.note_type === 'Credit') {
      const inv = db.prepare('SELECT * FROM invoices WHERE id = ?').get(n.invoice_id);
      const paid = Math.max(money.sub(inv.paid_amount, n.amount), 0);
      db.prepare("UPDATE invoices SET paid_amount = ?, remaining_amount = ?, status = CASE WHEN status = 'Cancelled' THEN status ELSE ? END, updated_at = datetime('now') WHERE id = ?")
        .run(paid, money.sub(inv.total, paid), invoiceService.deriveStatus(inv.total, paid), inv.id);
      const original=payoutCorrection&&db.prepare('SELECT entry_date FROM ledger_entries WHERE invoice_id=? AND credit=? AND description LIKE ? ORDER BY id LIMIT 1').get(inv.id,n.amount,'Credit note '+n.note_number+' against %');
      ledgerService.addEntry(db, { entry_date:original?.entry_date||null,customer_id: n.customer_id, invoice_id: inv.id, description: `Credit note ${n.note_number} voided`, debit: n.amount });
      bookingPaidSync.apply(db, inv.booking_id, -n.amount);
    } else if (n.party_type === 'customer') {
      invoiceService.cancel(n.generated_invoice_id); // fails (clearly) if that invoice already has payments
    } else {
      const bill = db.prepare('SELECT * FROM supplier_invoices WHERE id = ?').get(n.supplier_invoice_id);
      const paid = Math.max(money.sub(bill.paid_amount, n.amount), 0);
      db.prepare("UPDATE supplier_invoices SET paid_amount = ?, remaining_amount = ?, status = ?, updated_at = datetime('now') WHERE id = ?")
        .run(paid, money.sub(bill.total, paid), supplierInvoiceService.deriveStatus(bill.total, paid, bill.due_date), bill.id);
      supplierLedgerService.addEntry(db, { supplier_id: n.supplier_id, supplier_invoice_id: bill.id, description: `Credit note ${n.note_number} voided`, debit: n.amount });
    }
    db.prepare("UPDATE credit_notes SET status = 'Voided', voided_at = datetime('now'), void_reason = ?, voided_by = ? WHERE id = ?").run(reason ? String(reason).trim() : null, userId, id);
    log(db, 'Credit Note Voided', id, `${n.note_number} voided${reason ? ': ' + reason : ''}`, userId);
  });
  tx();
  return { success: true };
}

function list({ partyType = null, invoiceId = null, supplierInvoiceId = null, status = null, page = 1, pageSize = 25 } = {}) {
  const db = getDb();
  const where = []; const p = {};
  if (partyType) { where.push('n.party_type = @partyType'); p.partyType = partyType; }
  if (invoiceId) { where.push('n.invoice_id = @invoiceId'); p.invoiceId = invoiceId; }
  if (supplierInvoiceId) { where.push('n.supplier_invoice_id = @supplierInvoiceId'); p.supplierInvoiceId = supplierInvoiceId; }
  if (status) { where.push('n.status = @status'); p.status = status; }
  const w = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const total = db.prepare(`SELECT COUNT(*) AS c FROM credit_notes n ${w}`).get(p).c;
  const rows = db.prepare(
    `SELECT n.*, c.full_name AS customer_name, s.name AS supplier_name, i.invoice_number, si.invoice_number AS supplier_invoice_number
       FROM credit_notes n LEFT JOIN customers c ON c.id = n.customer_id LEFT JOIN suppliers s ON s.id = n.supplier_id
       LEFT JOIN invoices i ON i.id = n.invoice_id LEFT JOIN supplier_invoices si ON si.id = n.supplier_invoice_id
       ${w} ORDER BY n.id DESC LIMIT @limit OFFSET @offset`
  ).all({ ...p, limit: pageSize, offset: (Math.max(1, page) - 1) * pageSize });
  return { rows, total, page, pageSize };
}

module.exports = { createCustomerCredit, createCustomerDebit, createSupplierCredit, voidNote, list };
