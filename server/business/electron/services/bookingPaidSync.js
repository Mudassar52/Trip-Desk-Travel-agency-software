/**
 * Keeps bookings.paid_amount in step with money that moves through an INVOICE.
 *
 * A payment (or an applied advance) recorded against an invoice used to update only the invoice, so the Bookings
 * list showed a stale Paid Amount while Booking 360 (which reads payments) showed the right one. The same signed
 * delta is applied to the booking the invoice belongs to, so every screen agrees.
 *
 * Incremental on purpose: a booking created with an opening paid amount keeps it. Never throws, never goes below zero.
 */
function apply(db, bookingId, delta) {
  if (!bookingId || !delta) return;
  const booking = db.prepare('SELECT id, total_price, paid_amount FROM bookings WHERE id = ?').get(bookingId);
  if (!booking) return;
  const paid = Math.max(Math.round((Number(booking.paid_amount || 0) + Number(delta)) * 100) / 100, 0);
  db.prepare(`UPDATE bookings SET paid_amount = ?, remaining_amount = ?, updated_at = datetime('now') WHERE id = ?`)
    .run(paid, Math.round((Number(booking.total_price || 0) - paid) * 100) / 100, booking.id);
}

/**
 * An invoice says some amount is paid (typed on the invoice, or carried over from the booking). The booking must show
 * at least that much, so the Bookings list never lags behind its invoice. Only ever RAISES the booking's paid amount:
 * a booking with several invoices keeps the larger figure, and nothing here can lower what was really received.
 */
function raiseTo(db, bookingId, invoicePaid) {
  if (!bookingId) return;
  const booking = db.prepare('SELECT id, paid_amount FROM bookings WHERE id = ?').get(bookingId);
  if (!booking) return;
  const missing = Math.round((Number(invoicePaid || 0) - Number(booking.paid_amount || 0)) * 100) / 100;
  if (missing > 0.005) apply(db, bookingId, missing);
}

// Ordinary credits count as settlement in both records. Cancellation credits
// have already been offset on the booking by settleInvoices.
function invoiceCredit(db, invoiceId) {
  return db.prepare("SELECT COALESCE(SUM(amount),0) AS total FROM credit_notes WHERE invoice_id = ? AND party_type = 'customer' AND note_type = 'Credit' AND status = 'Active'").get(invoiceId).total;
}

function received(db, bookingId) {
  const row = db.prepare(`SELECT b.paid_amount, COALESCE(SUM(n.amount),0) AS credits FROM bookings b
    LEFT JOIN invoices i ON i.booking_id = b.id
    LEFT JOIN credit_notes n ON n.invoice_id = i.id AND n.party_type = 'customer' AND n.note_type = 'Credit' AND n.status = 'Active'
      AND NOT EXISTS (SELECT 1 FROM cancellation_credit_notes l WHERE l.credit_note_id = n.id)
    WHERE b.id = ? GROUP BY b.id, b.paid_amount`).get(bookingId);
  return Math.max(0, require('./money').sub(row.paid_amount, row.credits));
}

function ordinaryCredits(db,bookingId){
  return db.prepare(`SELECT COALESCE(SUM(n.amount),0) AS amount
      FROM credit_notes n JOIN invoices i ON i.id=n.invoice_id
      WHERE i.booking_id=? AND i.status<>'Cancelled' AND n.status='Active'
      AND n.party_type='customer' AND n.note_type='Credit'
      AND NOT EXISTS (SELECT 1 FROM cancellation_credit_notes l WHERE l.credit_note_id=n.id)`).get(bookingId).amount;
}
module.exports = { ordinaryCredits, apply, raiseTo, invoiceCredit, received };
