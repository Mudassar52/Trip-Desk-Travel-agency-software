const { getDb } = require('../../src/database/db');
const currencyService = require('./currencyService');
const { round2 } = require('./money');

// Management profit includes unbilled service costs. The statutory ledger stays posted-only.
function makeConverter() {
  const base = currencyService.getCurrency();
  const conv = (amount) => Number(amount || 0);
  return { base, conv, warnings: () => [] };
}

/** Per-row base-currency amounts for the three profit ingredients, with the dimensions the reports group by. */
function loadRows(db, c) {
  const invoices = db.prepare(
    `SELECT i.id, i.customer_id, i.booking_id, i.invoice_date AS d, GREATEST(i.total-COALESCE(i.tax,0),0) AS total, i.currency, b.booking_type
       FROM invoices i LEFT JOIN bookings b ON b.id = i.booking_id WHERE i.status != 'Cancelled'`
  ).all().map((r) => ({ ...r, amt: c.conv(r.total, r.currency, r.d) }));
  const bills = db.prepare(
    `SELECT si.id, ${require("./serviceCosts").billBucket} AS supplier_id, si.booking_id, si.invoice_date AS d, GREATEST(si.total-COALESCE(si.tax,0),0) AS total, si.currency, b.booking_type, b.customer_id
       FROM supplier_invoices si LEFT JOIN bookings b ON b.id = si.booking_id`
  ).all().map((r) => ({ ...r, amt: c.conv(r.total, r.currency, r.d) }));
  const {estimates,planned,plannedIds} = require('./serviceCosts').applyCosts(db,invoices,bills);
  for(const r of db.prepare(`SELECT p.invoice_id,p.booking_id,p.customer_id,p.cancel_date,b.booking_type,p.amount-p.tax_amount AS net
    FROM pending_cancellation_credits p JOIN bookings b ON b.id=p.booking_id`).all()){
    invoices.push({...r,id:'pending'+r.invoice_id,d:r.cancel_date,amt:-Number(r.net)});
  }
  const notes = db.prepare(
    `SELECT n.*, COALESCE(i.booking_id, si.booking_id) AS booking_id, b.booking_type, b.customer_id AS b_customer
       FROM credit_notes n LEFT JOIN invoices i ON i.id = n.invoice_id LEFT JOIN supplier_invoices si ON si.id = n.supplier_invoice_id
       LEFT JOIN bookings b ON b.id = COALESCE(i.booking_id, si.booking_id)
      WHERE n.status = 'Active' AND n.note_type = 'Credit'`
  ).all();
  for (const n of notes) {
    const amt = -c.conv(round2(Math.max(0,n.amount-(n.tax_amount||0))), n.currency, n.note_date); // a credit note lowers sales (customer) or cost (supplier)
    if (n.party_type === 'customer') invoices.push({ id: `cn${n.id}`, customer_id: n.customer_id, booking_id: n.booking_id, d: n.note_date, booking_type: n.booking_type, amt });
    else bills.push({ id: `scn${n.id}`, booking_id: n.booking_id, d: n.note_date, booking_type: n.booking_type, customer_id: n.b_customer, amt });
  }
  for (const r of db.prepare("SELECT r.id, r.d AS receipt_date, r.amount, r.booking_id, b.booking_type, b.customer_id FROM cancellation_cost_credits r LEFT JOIN bookings b ON b.id = r.booking_id").all()) {
    bills.push({ id: `srr${r.id}`, booking_id: r.booking_id, d: r.receipt_date, booking_type: r.booking_type, customer_id: r.customer_id, amt: -Number(r.amount || 0) });
  }
  const expenseCols = db.prepare('PRAGMA table_info(expenses)').all().map((x) => x.name);
  const hasAcct = expenseCols.includes('account_type') && expenseCols.includes('account_id');
  const expenses = db.prepare(
    `SELECT e.id, e.expense_date AS d, e.amount, e.related_booking_id, e.related_package_type, b.booking_type, b.customer_id,
            ${hasAcct ? "CASE e.account_type WHEN 'Bank' THEN (SELECT currency FROM bank_accounts WHERE id = e.account_id) WHEN 'Cash' THEN (SELECT currency FROM cash_accounts WHERE id = e.account_id) END" : 'NULL'} AS currency
       FROM expenses e LEFT JOIN bookings b ON b.id = e.related_booking_id`
  ).all().map((r) => ({ ...r, amt: c.conv(r.amount, r.currency, r.d) }));
  for(const row of db.prepare('SELECT day AS d, SUM(wages) AS amt FROM pay_events WHERE wages<>0 GROUP BY day').all())
    expenses.push({...row,related_package_type:'Payroll'});
  return { invoices, bills, expenses, estimates, planned, plannedIds };
}
const sum = (rows) => round2(rows.reduce((a, r) => a + r.amt, 0));

const inRange = (from, to) => (r) => {
  const d = String(r.d || '').slice(0, 10);
  return (!from || d >= from) && (!to || d <= to);
};

/** Optional { from, to } (YYYY-MM-DD, inclusive) limits every figure to that period, as the dashboard's date filter does. */
function getSummary({ from = null, to = null } = {}) {
  const db = getDb(); const c = makeConverter();
  const all = loadRows(db, c); const keep = inRange(from, to);
  const invoices = all.invoices.filter(keep); const bills = all.bills.filter(keep); const expenses = all.expenses.filter(keep);
  const revenue = sum(invoices); const supplierCost = sum(bills); const exp = sum(expenses);
  // Commissions are expensed when PAID (the General Ledger follows the same rule, so the two always agree). What has been
  // approved but not paid yet is a real obligation, so it is reported next to the profit instead of being hidden.
  const owed = round2(db.prepare("SELECT agent_id, commission_amount AS amt, currency, approved_date AS d FROM commissions WHERE status = 'Approved'").all()
    .filter((r) => keep({ d: r.d })).reduce((a, r) => a + c.conv(r.amt, r.currency, r.d), 0));
  const profit = round2(revenue - supplierCost - exp);
  const provisionalCost = sum(bills.filter(r=>r.provisional));
  const estimatedCost = round2(sum(all.planned.filter(keep)) + sum(bills.filter(r=>!all.plannedIds.has(r.booking_id))));
  return { estimatedProfit: round2(revenue-estimatedCost-exp), provisionalCost, postedProfit: round2(profit+provisionalCost),
    currency: c.base, revenue, supplierCost, expenses: exp, profit, commissionOwed: owed, profitAfterOwedCommission: round2(profit - owed), warnings: c.warnings() };
}

function getMonthly(months = 6) {
  const db = getDb(); const c = makeConverter();
  const list = [];
  const now = new Date();
  for (let i = months - 1; i >= 0; i--) {
    const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
    list.push({ key: `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`, label: d.toLocaleString('en-US', { month: 'short', year: '2-digit' }) });
  }
  const { invoices, bills, expenses } = loadRows(db, c);
  const bucket = (rows) => { const m = {}; for (const r of rows) { const k = String(r.d || '').slice(0, 7); m[k] = (m[k] || 0) + r.amt; } return m; };
  const rev = bucket(invoices); const cost = bucket(bills); const exp = bucket(expenses);
  return list.map((m) => ({
    key: m.key,
    month: m.label,
    revenue: round2(rev[m.key] || 0),
    supplierCost: round2(cost[m.key] || 0),
    expenses: round2(exp[m.key] || 0),
    profit: round2((rev[m.key] || 0) - (cost[m.key] || 0) - (exp[m.key] || 0))
  }));
}

/** Groups by the booking type (Umrah, Hajj, Tour, ...) plus "Custom / Not Linked"; costs and expenses follow the same booking link. */
function getByBookingType({from=null,to=null}={}) {
  const keep=inRange(from,to);
  const db = getDb(); const c = makeConverter();
  const { invoices, bills, expenses } = loadRows(db, c);
  // Classify only from the sale record. An edited template must never move past sales.
  const segments = new Map();
  for(const row of db.prepare("SELECT id,package_snapshot FROM bookings WHERE booking_type='Tour' AND package_snapshot IS NOT NULL").all()){
    try {
      const snap=typeof row.package_snapshot==='string'?JSON.parse(row.package_snapshot):row.package_snapshot;
      const region=snap?.fares?.plan?.region;
      if(region==='Domestic'||region==='International')segments.set(row.id,region+' Tour');
    } catch { /* Old free-text snapshots remain in the original Tour row. */ }
  }
  const category=r=>segments.get(r.booking_id??r.related_booking_id)||r.booking_type;
  const map = Object.create(null);
  const slot = (t) => (map[t] = map[t] || { type: t, revenue: 0, supplierCost: 0, expenses: 0 });
  for (const r of invoices.filter(keep)) slot(category(r) || 'Custom / Not Linked').revenue += r.amt;
  for (const r of bills.filter(keep)) slot(category(r) || 'General / Overhead').supplierCost += r.amt;
  for (const r of expenses.filter(keep)) slot(category(r) || r.related_package_type || 'General / Overhead').expenses += r.amt;
  return Object.values(map)
    .map((r) => ({ type: r.type, revenue: round2(r.revenue), supplierCost: round2(r.supplierCost), expenses: round2(r.expenses), profit: round2(r.revenue - r.supplierCost - r.expenses) }))
    .sort((a, b) => b.revenue - a.revenue);
}

function getByCustomer(customerId) {
  const db = getDb(); const c = makeConverter();
  const { invoices, bills, expenses } = loadRows(db, c);
  const revenue = sum(invoices.filter((r) => r.customer_id === customerId));
  const supplierCost = sum(bills.filter((r) => r.customer_id === customerId));
  const exp = sum(expenses.filter((r) => r.customer_id === customerId && r.related_booking_id));
  return { currency: c.base, revenue, supplierCost, expenses: exp, profit: round2(revenue - supplierCost - exp), warnings: c.warnings() };
}

/**
 * Per-booking profit: Estimated is the booking's sold price vs. its supplier costs; Actual folds in real invoiced
 * revenue and any expenses tagged to this booking. Amounts are in the base currency.
 */
function getByBooking(bookingId) {
  const db = getDb(); const c = makeConverter();
  const bookingCols = db.prepare('PRAGMA table_info(bookings)').all().map((x) => x.name);
  const booking = db.prepare(`SELECT total_price, status, ${bookingCols.includes('currency') ? 'currency' : 'NULL AS currency'} FROM bookings WHERE id = ?`).get(bookingId);
  bookingId = Number(bookingId);
  const { invoices, bills, expenses, estimates } = loadRows(db, c);
  const revenue = sum(invoices.filter((r) => r.booking_id === bookingId));
  const supplierCost = sum(bills.filter((r) => r.booking_id === bookingId));
  const exp = sum(expenses.filter((r) => r.related_booking_id === bookingId));
  const estimatedRevenue = booking?.status === "Cancelled" ? revenue : booking ? round2(c.conv(booking.total_price, booking.currency, null)) : 0;
  const estimatedCost = round2([...(estimates.get(bookingId)?.values() || [])].reduce((a,b)=>a+b,0)) || supplierCost;
  const estimatedProfit = round2(estimatedRevenue - estimatedCost);
  const actualProfit = round2(revenue - supplierCost - exp);
  return {
    currency: c.base,
    revenue, expenses: exp, supplierCost, profit: actualProfit,
    estimatedRevenue, estimatedCost, estimatedProfit,
    actualRevenue: revenue, actualCost: supplierCost, actualProfit,
    profitMargin: revenue > 0 ? (actualProfit / revenue) * 100 : 0,
    warnings: c.warnings()
  };
}

/** Profit of a set of bookings (e.g. one Umrah group departure) in ONE pass over the data, in the base currency. */
function getByBookings(bookingIds) {
  const ids = new Set(bookingIds);
  const db = getDb(); const c = makeConverter();
  const { invoices, bills, expenses } = loadRows(db, c);
  const revenue = sum(invoices.filter((r) => ids.has(r.booking_id)));
  const supplierCost = sum(bills.filter((r) => ids.has(r.booking_id)));
  const exp = sum(expenses.filter((r) => ids.has(r.related_booking_id)));
  return { currency: c.base, revenue, supplierCost, expenses: exp, profit: round2(revenue - supplierCost - exp), warnings: c.warnings() };
}

module.exports = { getSummary, getMonthly, getByBookingType, getByCustomer, getByBooking, getByBookings };

// Whole-table aggregates: cached until the next write (see memoByDb.js for the exact invalidation rules).
require('./memoByDb').memoizeExports('profit', module.exports, ['getSummary', 'getMonthly', 'getByBookingType', 'getByCustomer']);
