/**
 * Explicit, reviewable data corrections for databases created before the workflow fixes.
 *
 * Nothing here runs by itself: this project's upgrade rule is that opening an old database must leave every stored row exactly
 * as it was. Each check first PREVIEWS what it would change; only when someone presses "Correct" is anything written, and every
 * change is recorded in the audit log.
 *
 *   paidAmounts  - money received through an INVOICE used to stay off bookings.paid_amount, so the Bookings list shows a stale
 *                  figure. A booking with exactly ONE live invoice is raised to that invoice's paid amount (the invoice was seeded
 *                  from the booking's own figure, so it carries any opening amount too). Only ever raised, never lowered.
 *                  Bookings with several invoices are skipped: each invoice may carry the same opening amount, so summing could overstate.
 *   legacyLeads  - leads still on the old "Converted" stage (set the moment a customer record was made, before any sale) are
 *                  placed where the evidence says they are: a booking exists -> Won; an accepted / sent quotation -> Negotiation /
 *                  Quotation Sent; otherwise Qualified.
 */
const { getDb } = require('../../src/database/db');

function paidAmountRows(db) {
  return db.prepare(
    `SELECT b.id, b.booking_code, b.total_price, b.paid_amount, i.invoice_number, i.paid_amount AS invoice_paid
     FROM bookings b JOIN invoices i ON i.booking_id = b.id AND i.status <> 'Cancelled'
     WHERE (SELECT COUNT(*) FROM invoices x WHERE x.booking_id = b.id AND x.status <> 'Cancelled') = 1
       AND i.paid_amount > b.paid_amount + 0.005
     ORDER BY b.id`
  ).all();
}

function legacyLeadRows(db) {
  const hasBooking = db.prepare(`SELECT 1 FROM bookings WHERE customer_id = ? AND status <> 'Cancelled' LIMIT 1`);
  const hasWonQuote = db.prepare(`SELECT 1 FROM quotations WHERE lead_id = ? AND status = 'Converted' LIMIT 1`);
  const quoteStatus = db.prepare(`SELECT status FROM quotations WHERE lead_id = ? AND status IN ('Accepted','Sent') ORDER BY CASE status WHEN 'Accepted' THEN 0 ELSE 1 END LIMIT 1`);
  return db.prepare(`SELECT id, lead_code, full_name, converted_customer_id FROM leads WHERE status = 'Converted' ORDER BY id`).all().map((l) => {
    let to = 'Qualified';
    if (hasWonQuote.get(l.id) || (l.converted_customer_id && hasBooking.get(l.converted_customer_id))) to = 'Won';
    else { const q = quoteStatus.get(l.id); if (q) to = q.status === 'Accepted' ? 'Negotiation' : 'Quotation Sent'; }
    return { id: l.id, lead_code: l.lead_code, full_name: l.full_name, from: 'Converted', to };
  });
}

/**
 * Bookings cancelled BEFORE the invoice credit existed (or by editing the status): the invoice still counts as a sale and a receivable.
 * What would be credited is what the invoice still shows unpaid, less what the cancellation record says the customer owes.
 */
function cancelledBookingRows(db) {
  const cancellation = require('./cancellationService');
  const rows = db.prepare(
    `SELECT b.id, b.booking_code,
            (SELECT COALESCE(SUM(i.remaining_amount), 0) FROM invoices i WHERE i.booking_id = b.id AND i.status <> 'Cancelled' AND i.remaining_amount > 0.004) AS open
     FROM bookings b WHERE b.status = 'Cancelled' ORDER BY b.id`
  ).all();
  const out = [];
  for (const b of rows) {
    if (!(b.open > 0.004)) continue;
    const rec = db.prepare("SELECT amount_due_from_customer AS due, refund_amount, refund_pending_approval AS pend, refund_id FROM booking_cancellations WHERE booking_id = ? AND COALESCE(status, 'Active') = 'Active' ORDER BY id DESC LIMIT 1").get(b.id);
    if (rec && (rec.pend || rec.refund_amount>0) && !rec.refund_id) continue; // waits for its refund approval
    if (cancellation.hasActiveCredit(db, b.id)) continue;
    const credit = Math.round((b.open - (rec ? rec.due : 0)) * 100) / 100;
    if (credit > 0.004) out.push({ id: b.id, booking_code: b.booking_code, open: b.open, credit });
  }
  return out;
}

const CHECKS = {
  cancelledBookings: {
    title: 'Cancelled bookings whose invoice still counts as a sale or as money owed',
    preview: (db) => cancelledBookingRows(db).map((r) => ({ id: r.id, label: `${r.booking_code} (unpaid on invoice ${r.open})`, from: r.open, to: r.open - r.credit })),
    apply: (db) => {
      const cancellation = require('./cancellationService');
      let fixed = 0;
      for (const r of cancelledBookingRows(db)) {
        try { db.transaction(() => cancellation.settleInvoices(db, r.id))(); fixed++; } catch (e) {
          db.prepare("INSERT INTO audit_logs (action, record_type, record_id, description) VALUES ('Cancelled Booking Invoice Credit Failed', 'booking', ?, ?)").run(r.id, `Skipped ${r.booking_code}: ${e.message}`);
        }
      }
      return fixed;
    }
  },
  paidAmounts: {
    title: 'Booking paid amounts that do not match their invoice',
    preview: (db) => paidAmountRows(db).map((r) => ({
      id: r.id, label: `${r.booking_code} (invoice ${r.invoice_number})`, from: r.paid_amount, to: r.invoice_paid
    })),
    apply: (db) => {
      const rows = paidAmountRows(db);
      for (const r of rows) {
        db.prepare(`UPDATE bookings SET paid_amount = ?, remaining_amount = ?, updated_at = datetime('now') WHERE id = ?`).run(r.invoice_paid, r.total_price - r.invoice_paid, r.id);
        db.prepare(`INSERT INTO audit_logs (action, record_type, record_id, description) VALUES ('Booking Paid Reconciled', 'booking', ?, ?)`)
          .run(r.id, `Paid amount corrected from ${r.paid_amount} to ${r.invoice_paid} to match invoice ${r.invoice_number}.`);
      }
      return rows.length;
    }
  },
  legacyLeads: {
    title: 'Leads still on the old "Converted" stage',
    preview: (db) => legacyLeadRows(db).map((l) => ({ id: l.id, label: `${l.lead_code} ${l.full_name}`, from: l.from, to: l.to })),
    apply: (db) => {
      const rows = legacyLeadRows(db);
      for (const l of rows) {
        db.prepare(`UPDATE leads SET status = ?, updated_at = datetime('now') WHERE id = ?`).run(l.to, l.id);
        db.prepare(`INSERT INTO lead_activities (lead_id, activity_type, description) VALUES (?, 'StatusChange', ?)`)
          .run(l.id, `Status changed from "Converted" to "${l.to}" (data check: Converted is now Won, set only when a booking exists)`);
      }
      return rows.length;
    }
  }
};

function checkOf(kind) {
  if (!CHECKS[kind]) throw new Error('Unknown data check.');
  return CHECKS[kind];
}

function preview(kind) {
  const c = checkOf(kind);
  return { kind, title: c.title, rows: c.preview(getDb()) };
}

function apply(kind) {
  const c = checkOf(kind);
  const db = getDb();
  return { kind, fixed: db.transaction(() => c.apply(db))() };
}

module.exports = { preview, apply, KINDS: Object.keys(CHECKS) };
