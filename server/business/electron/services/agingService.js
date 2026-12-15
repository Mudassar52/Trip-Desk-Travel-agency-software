const { getDb } = require('../../src/database/db');
const { round2 } = require('./money');

/**
 * Aging of what customers owe (invoices) and what the agency owes suppliers (supplier bills).
 * An item ages from its DUE date (invoice date when no due date was set). Buckets: Not yet due, 1-30, 31-60, 61-90,
 * over 90 days past due. One row per party AND currency - amounts in different currencies are never added together;
 * the totals row is only given when every row is in the same currency.
 */
const BUCKETS = [
  { key: 'current', label: 'Not Yet Due' },
  { key: 'd1_30', label: '1-30 Days' },
  { key: 'd31_60', label: '31-60 Days' },
  { key: 'd61_90', label: '61-90 Days' },
  { key: 'd90_plus', label: 'Over 90 Days' }
];

function bucketOf(daysPastDue) {
  if (daysPastDue <= 0) return 'current';
  if (daysPastDue <= 30) return 'd1_30';
  if (daysPastDue <= 60) return 'd31_60';
  if (daysPastDue <= 90) return 'd61_90';
  return 'd90_plus';
}

function build({ items, partyLabel, asOf }) {
  const rows = new Map();
  for (const it of items) {
    const key = `${it.party_id}|${it.currency}`;
    if (!rows.has(key)) rows.set(key, { party: it.party_name, currency: it.currency, current: 0, d1_30: 0, d31_60: 0, d61_90: 0, d90_plus: 0, total: 0 });
    const r = rows.get(key);
    const b = bucketOf(it.days_past_due);
    r[b] = round2(r[b] + it.balance);
    r.total = round2(r.total + it.balance);
  }
  const list = [...rows.values()].sort((a, b) => b.total - a.total);
  const currencies = [...new Set(list.map((r) => r.currency))];
  const totals = currencies.length <= 1
    ? Object.fromEntries(['current', 'd1_30', 'd31_60', 'd61_90', 'd90_plus', 'total'].map((k) => [k, round2(list.reduce((s, r) => s + r[k], 0))]))
    : null;
  return {
    asOf,
    columns: [
      { key: 'party', label: partyLabel }, { key: 'currency', label: 'Currency' },
      ...BUCKETS.map((b) => ({ key: b.key, label: b.label, money: true })),
      { key: 'total', label: 'Total Due', money: true }
    ],
    rows: list,
    totals: totals || undefined,
    note: currencies.length > 1 ? 'Several currencies are shown on separate rows and are not added together.' : undefined
  };
}

const asOfDate = (db, asOf) => (asOf && /^\d{4}-\d{2}-\d{2}/.test(asOf) ? String(asOf).slice(0, 10) : db.prepare("SELECT date('now') AS d").get().d);

function customerAging({ asOf = null, customerId = null } = {}) {
  const db = getDb();
  const day = asOfDate(db, asOf);
  const params = { day };
  let extra = '';
  if (customerId) { extra = 'AND i.customer_id = @customerId'; params.customerId = customerId; }
  const items = db.prepare(
    `SELECT i.customer_id AS party_id, c.full_name AS party_name, COALESCE(i.currency, 'PKR') AS currency, i.remaining_amount AS balance,
            CAST(julianday(@day) - julianday(date(COALESCE(NULLIF(i.due_date, ''), i.invoice_date))) AS INTEGER) AS days_past_due
       FROM invoices i JOIN customers c ON c.id = i.customer_id
      WHERE i.status NOT IN ('Cancelled', 'Paid') AND i.remaining_amount > 0.004 AND date(i.invoice_date) <= date(@day) ${extra}`
  ).all(params);
  const out = build({ items, partyLabel: 'Customer', asOf: day });
  return { title: 'Customer Aging Report', ...out };
}

function supplierAging({ asOf = null, supplierId = null } = {}) {
  const db = getDb();
  const day = asOfDate(db, asOf);
  const params = { day };
  let extra = '';
  if (supplierId) { extra = 'AND s.supplier_id = @supplierId'; params.supplierId = supplierId; }
  const items = db.prepare(
    `SELECT s.supplier_id AS party_id, sp.name AS party_name, COALESCE(s.currency, 'PKR') AS currency, s.remaining_amount AS balance,
            CAST(julianday(@day) - julianday(date(COALESCE(NULLIF(s.due_date, ''), s.invoice_date))) AS INTEGER) AS days_past_due
       FROM supplier_invoices s JOIN suppliers sp ON sp.id = s.supplier_id
      WHERE s.status != 'Paid' AND s.remaining_amount > 0.004 AND date(s.invoice_date) <= date(@day) ${extra}`
  ).all(params);
  const out = build({ items, partyLabel: 'Supplier', asOf: day });
  return { title: 'Supplier Aging Report', ...out };
}

module.exports = { BUCKETS, bucketOf, customerAging, supplierAging };
