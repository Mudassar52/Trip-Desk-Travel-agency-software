/**
 * Cancellation Register and Cancellation Report.
 *
 * Read-only: every figure comes from records that already exist (booking_cancellations, refunds, payments, invoices, supplier_invoices).
 * Nothing is stored or posted here, so it can never disagree with the books. Money is the app's single currency.
 *
 * Definitions (so no figure is counted twice):
 *   Booking amount        the booking's total when it was cancelled
 *   Customer paid         what the customer had actually paid when it was cancelled (payments received, net of earlier refunds)
 *   Agency fee            the agency's own cancellation fee
 *   Supplier charge       what suppliers charge for the cancellation (their share is a cost, never agency income)
 *   Total deductions      what is kept from the customer = agency fee + supplier charges passed on to the customer
 *   Refund due            what the cancellation says goes back to the customer
 *   Refund paid           refunds really recorded on the booking since the cancellation (voided refunds are gone, so not counted)
 *   Refund remaining      due - paid (never below 0)
 *   Still owed by customer  cancellation charge not yet collected (paid less than the deductions)
 *   Cancellation profit   total deductions kept from the customer - supplier charges
 * A cancellation that was reversed (booking set back from Cancelled) is listed with status Reversed and is NOT part of any total.
 */
const { getDb } = require('../../src/database/db');
const money = require('./money');

function rows(filters = {}) {
  const db = getDb();
  const where = []; const params = {};
  if (filters.from) { where.push('c.cancel_date >= @from'); params.from = filters.from; }
  if (filters.to) { where.push('c.cancel_date <= @to'); params.to = filters.to; }
  if (filters.customer) { where.push('cu.full_name LIKE @cust'); params.cust = `%${String(filters.customer).trim()}%`; }
  if (filters.package_type) { where.push('b.booking_type = @ptype'); params.ptype = filters.package_type; }
  if (filters.status) { where.push("COALESCE(c.status, 'Active') = @st"); params.st = filters.status; }
  const list = db.prepare(
    `SELECT c.*, b.booking_code, b.booking_type, b.destination, b.customer_id, cu.full_name AS customer_name, b.status AS booking_status,
       COALESCE(st.outstanding,0) AS outstanding, st.supplier_ids,
       b.paid_amount AS current_paid, COALESCE(cr.credits,0) AS ordinary_credits,
       (SELECT COALESCE(SUM(r.refund_amount),0) FROM refunds r WHERE r.cancellation_id=c.id) AS paid_out
       FROM booking_cancellations c JOIN bookings b ON b.id = c.booking_id JOIN customers cu ON cu.id = b.customer_id
       LEFT JOIN (SELECT cancellation_id,json_agg(supplier_id) AS supplier_ids,SUM(refund_due-refund_received) AS outstanding
         FROM supplier_cancellation_settlements WHERE status<>'Reversed' GROUP BY cancellation_id) st ON st.cancellation_id=c.id
       LEFT JOIN (SELECT i.booking_id,SUM(n.amount) AS credits FROM invoices i JOIN credit_notes n ON n.invoice_id=i.id
         WHERE n.party_type='customer' AND n.note_type='Credit' AND n.status='Active'
         AND NOT EXISTS (SELECT 1 FROM cancellation_credit_notes l WHERE l.credit_note_id=n.id)
         GROUP BY i.booking_id) cr ON cr.booking_id=b.id
      ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY c.cancel_date DESC, c.id DESC`
  ).all(params);
  const names=new Map();
  const supplierName=id=>{
    if(!names.has(id))names.set(id,db.prepare('SELECT name FROM suppliers WHERE id = ?').get(id)?.name);
    return names.get(id);
  };
  const out = [];
  for (const c of list) {
    const lines = c.lines_json ? JSON.parse(c.lines_json) : [];
    const supplierIds = [...new Set([...lines.filter((l) => l.supplier_id).map((l) => l.supplier_id),...(c.supplier_ids||[])])];
    if (filters.supplier_id && !supplierIds.includes(Number(filters.supplier_id))) continue;
    const reversed = (c.status || 'Active') === 'Reversed';
    const paidOut = reversed ? 0 : money.round2(c.paid_out);
    const due = money.round2(c.refund_amount || 0);
    const remaining = reversed ? 0 : money.round2(Math.max(due - paidOut, 0));
    let refundStatus = 'No refund';
    if (due > 0) refundStatus = c.refund_pending_approval && !c.refund_id && paidOut <= 0 ? 'Pending approval' : (remaining <= 0.004 ? 'Refunded' : (paidOut > 0 ? 'Partially refunded' : 'Refund pending'));
    if (reversed) refundStatus = 'Reversed';
    if (filters.refund_status && filters.refund_status !== refundStatus) continue;
    const stillOwed = reversed ? 0 : money.round2(Math.max(c.customer_charge - Math.max(0,money.sub(c.current_paid,c.ordinary_credits)), 0));
    out.push({
      id: c.id, booking_id: c.booking_id, booking_code: c.booking_code, customer_id: c.customer_id, customer_name: c.customer_name,
      package_type: c.booking_type, package_name: c.destination || c.booking_type,
      suppliers: supplierIds.map(supplierName).filter(Boolean).join(', ') || '—', supplier_ids: supplierIds,
      booking_amount: c.booking_total, customer_paid: c.paid_amount, agency_fee: c.agency_fee, supplier_charge: c.supplier_charge_total,
      total_deductions: c.customer_charge, refund_due: due, refund_paid: paidOut, refund_remaining: remaining, still_owed_by_customer: stillOwed,
      cancel_date: c.cancel_date, status: c.status || 'Active', refund_status: refundStatus, reason: c.reason,
      supplier_refund_expected: reversed ? 0 : money.round2(c.outstanding)
    });
  }
  return out;
}

function register(filters = {}) {
  const all = rows(filters);
  const pageSize = Math.min(Math.max(Number(filters.pageSize) || 25, 1), 200);
  const page = Math.max(Number(filters.page) || 1, 1);
  return { rows: all.slice((page - 1) * pageSize, page * pageSize), total: all.length, page, pageSize, summary: summarize(all) };
}

function summarize(all) {
  const live = all.filter((r) => r.status !== 'Reversed');
  const sum = (k) => money.round2(live.reduce((a, r) => a + (Number(r[k]) || 0), 0));
  const agency = sum('agency_fee'); const supplier = sum('supplier_charge'); const deductions = sum('total_deductions');
  return {
    cancelled_bookings: live.length, reversed_cancellations: all.length - live.length,
    cancelled_booking_value: sum('booking_amount'), customer_paid_at_cancellation: sum('customer_paid'),
    agency_cancellation_fees: agency, supplier_cancellation_charges: supplier, charges_kept_from_customers: deductions,
    total_refund_due: sum('refund_due'), total_refund_paid: sum('refund_paid'), pending_customer_refunds: sum('refund_remaining'),
    supplier_refund_receivable: sum('supplier_refund_expected'), outstanding_cancellation_charges: sum('still_owed_by_customer'),
    cancellation_profit: money.round2(deductions - supplier)
  };
}

/** One cancellation as the register shows it (null when it does not exist). */
function rowById(id) { return rows({}).find((r) => r.id === Number(id)) || null; }
/** The booking's live (not reversed) cancellation, if any - used by the refund voucher. */
function latestForBooking(bookingId) { return rows({ status: 'Active' }).find((r) => r.booking_id === Number(bookingId)) || null; }

/**
 * Sales picture with cancellations separated out, for the dashboard. One range ({from,to}, or none = all time).
 *   Gross booking sales       every real invoice (voided ones excluded) raised in the range - the historical value, never reduced
 *   Active booking sales      the part of it that belongs to bookings that are not cancelled
 *   Cancelled booking value   what the bookings cancelled in the range were worth (kept visible)
 *   Net sales                 gross less customer credit notes = the Dashboard's Total Sales. Net = active + cancellation revenue kept
 *   Cancellation revenue kept net sales not coming from active bookings: the charges kept from customers of cancelled bookings
 *   Agency cancellation revenue / Supplier cancellation expenses   the agency's own fee vs. what suppliers charge (a cost, never income)
 *   Net profit                from profitService - the same figure as the Profit report and the General Ledger
 * Refund figures are those of the cancellations cancelled in the range.
 */
function dashboard(range = {}) {
  const db = getDb();
  const has = !!(range && range.from && range.to);
  const rp = has ? { from: range.from, to: range.to } : {};
  const df = (col) => (has ? `AND date(${col}) BETWEEN date(@from) AND date(@to)` : '');
  const gross = db.prepare(`SELECT COALESCE(SUM(total), 0) AS s FROM invoices WHERE status != 'Cancelled' ${df('invoice_date')}`).get(rp).s;
  const active = db.prepare(`SELECT COALESCE(SUM(i.total), 0) AS s FROM invoices i LEFT JOIN bookings b ON b.id = i.booking_id
      WHERE i.status != 'Cancelled' AND COALESCE(b.status, '') != 'Cancelled' ${df('i.invoice_date')}`).get(rp).s;
  const credits = db.prepare(`SELECT COALESCE(SUM(amount), 0) AS s FROM credit_notes WHERE status = 'Active' AND note_type = 'Credit' AND party_type = 'customer' ${df('note_date')}`).get(rp).s;
  const net = money.round2(gross - credits);
  const sm = summarize(rows(has ? { from: range.from, to: range.to } : {}));
  const profit = require('./profitService').getSummary(has ? { from: range.from, to: range.to } : {}).profit;
  return {
    gross_booking_sales: money.round2(gross), active_booking_sales: money.round2(active), cancelled_booking_value: sm.cancelled_booking_value,
    net_sales: net, cancellation_revenue_kept: money.round2(net - active),
    agency_cancellation_revenue: sm.agency_cancellation_fees, supplier_cancellation_expenses: sm.supplier_cancellation_charges,
    total_refund_due: sm.total_refund_due, total_refund_paid: sm.total_refund_paid, pending_refunds: sm.pending_customer_refunds,
    cancelled_bookings: sm.cancelled_bookings, net_profit: money.round2(profit), net_profit_margin: net > 0 ? money.round2((profit / net) * 100) : 0
  };
}

function summary(filters = {}) { return summarize(rows(filters)); }
function exportRows(filters = {}) { return rows(filters); }

module.exports = { register, summary, exportRows, rowById, latestForBooking, dashboard };
