const { getDb } = require('../../src/database/db');

/**
 * Voided receipts keep their number. The live row is still removed (every report reads the live tables, so a voided
 * payment correctly drops out of them), but a full copy goes to voided_records with who/when/why, so PAY-00012 never
 * silently disappears and the gap in the sequence can always be explained.
 */
const PREFIX = { payment: 'PAY', supplier_payment: 'SPAY', refund: 'REF', expense: 'EXP', invoice: 'INV', supplier_invoice: 'SINV' };

function archive(db, type, row, { reason = null, userId = null, partyId = null } = {}) {
  const first = (...v) => { for (const x of v) if (x !== undefined && x !== null) return x; return null; };
  const receiptNo = (type === 'invoice' || type === 'supplier_invoice') && row.invoice_number
    ? row.invoice_number
    : `${PREFIX[type] || type.toUpperCase()}-${String(row.id).padStart(5, '0')}`;
  db.prepare(
    `INSERT INTO voided_records (record_type, record_id, receipt_no, party_id, amount, currency, original_date, snapshot, reason, voided_by)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(type, row.id, receiptNo, partyId, first(row.amount, row.refund_amount, row.total), row.currency || null,
    first(row.payment_date, row.refund_date, row.expense_date, row.invoice_date), JSON.stringify(row), reason ? String(reason).trim() : null, userId);
}

function list({ type = null, page = 1, pageSize = 25 } = {}) {
  const db = getDb();
  const where = type ? 'WHERE record_type = @type' : '';
  const total = db.prepare(`SELECT COUNT(*) AS c FROM voided_records ${where}`).get({ type }).c;
  const rows = db.prepare(
    `SELECT v.id, v.record_type, v.record_id, v.receipt_no, v.party_id, v.amount, v.currency, v.original_date, v.reason, v.voided_by, v.voided_at,
            u.full_name AS voided_by_name
       FROM voided_records v LEFT JOIN users u ON u.id = v.voided_by ${where}
      ORDER BY v.id DESC LIMIT @limit OFFSET @offset`
  ).all({ type, limit: pageSize, offset: (Math.max(1, page) - 1) * pageSize });
  return { rows, total, page, pageSize };
}

module.exports = { archive, list };
