/**
 * Printable CANCELLATION STATEMENT: the customer's complete money picture of one cancellation, in the same agency header / A4 layout as
 * the receipts and vouchers. Every figure comes from cancellationReportService (the same numbers as the Cancellation Register), so the
 * paper can never disagree with the screen.
 */
const { getDb } = require('../../src/database/db');
const settingsService = require('./settingsService');
const docLanguage = require('./documentLanguage');
const { signaturesHtml } = require('./voucherTheme');
const { shell, kv, agencyBlockHtml } = require('./voucherService');
const { formatMoney } = require('./moneyFormat');
const report = require('./cancellationReportService');

const money = (n) => formatMoney(n);
const day = (d) => (d ? String(d).slice(0, 10) : '');

function buildStatementHtml(cancellationId, langIn = 'en') {
  const lang = docLanguage.normLang(langIn);
  const db = getDb();
  const r = report.rowById(cancellationId);
  if (!r) throw new Error('Cancellation not found.');
  const rec = db.prepare('SELECT * FROM booking_cancellations WHERE id = ?').get(r.id);
  const customer = db.prepare('SELECT full_name, phone FROM customers WHERE id = ?').get(r.customer_id) || {};
  const lines = rec.lines_json ? JSON.parse(rec.lines_json) : [];
  const waivers = db.prepare('SELECT * FROM cancellation_fee_waivers WHERE cancellation_id = ? ORDER BY id').all(r.id);
  const settings = settingsService.getAll();
  const passed = r.total_deductions - r.agency_fee; // supplier charges passed on to the customer

  const body = `
    <p class="section-title">Booking</p>
    ${kv([['Customer', customer.full_name], ['Phone', customer.phone], ['Booking No.', r.booking_code], ['Package', r.package_name],
      ['Cancellation No.', `CAN-${String(r.id).padStart(5, '0')}`], ['Cancellation Date', day(r.cancel_date)], ['Reason', r.reason], ['Status', r.status]].filter(([, v]) => v), lang)}
    <p class="section-title">Cancellation charges</p>
    ${kv([
      ['Agency cancellation fee', money(r.agency_fee)],
      ...lines.filter((l) => l.supplier_charge > 0).map((l) => [`${l.line_type}: ${l.label}${l.supplier_name ? ` (${l.supplier_name})` : ''}`, money(l.supplier_charge)]),
      ['Supplier charges passed on to the customer', money(Math.max(passed, 0))],
      ...waivers.map((w) => [`${w.fee_kind} fee waived (${w.reason})`, `${money(w.original_fee)} → ${money(w.final_fee)}`]),
      ['Total charges kept', money(r.total_deductions)]
    ], lang)}
    <p class="section-title">Your money</p>
    ${kv([
      ['Original booking amount', money(r.booking_amount)],
      ['Total amount paid', money(r.customer_paid)],
      ['Less: total charges kept', money(r.total_deductions)],
      ['Total refund due', money(r.refund_due)],
      ['Refunded so far', money(r.refund_paid)],
      ['Remaining refund', money(r.refund_remaining)],
      ...(r.still_owed_by_customer > 0 ? [['Cancellation charge still to be paid by you', money(r.still_owed_by_customer)]] : [])
    ], lang)}
    ${signaturesHtml(['Customer signature', 'Authorised by'], settings, lang)}`;
  return {
    html: shell('Cancellation Statement', agencyBlockHtml(settings), body, 'This statement shows the complete financial result of the cancellation. Keep it with the cancelled booking file.', lang),
    suggestedName: `CAN-${String(r.id).padStart(5, '0')}-${String(customer.full_name || 'Customer').replace(/[^\w]+/g, '_').slice(0, 40)}.pdf`
  };
}

module.exports = { buildStatementHtml };
