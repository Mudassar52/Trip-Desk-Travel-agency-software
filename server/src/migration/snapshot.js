const crypto = require('crypto');
/**
 * Migration checks, written once for both sides: the desktop (SQLite) side builds an "audit" from the computer's own database, and the server side
 * checks the central copy against it. Nothing here touches a database - it works on plain rows (column objects), so both sides use the SAME arithmetic.
 *
 * What is compared, per synced table:
 *  - the number of records;
 *  - a content fingerprint (order independent) of the ordinary columns - without the columns that legitimately move after the copy (paid amounts and balances
 *    are added up through signed amounts) or that are recomputed (remaining amount, running balance, payment-driven status);
 *  - the money totals (invoices, payments, ledger, bank/cash balances, account movements), to the cent;
 *  - each customer's ledger balance (compared as a sorted list, so it does not depend on local ids);
 *  - that every reference points at a record that exists.
 */
const SYNCED_TABLES = ['customers', 'bookings', 'invoices', 'invoice_items', 'payments', 'ledger_entries', 'bank_accounts', 'cash_accounts', 'account_transactions'];
const MONEY = { bookings: ['total_price', 'paid_amount'], invoices: ['subtotal', 'discount', 'tax', 'total', 'paid_amount'], invoice_items: ['line_total'], payments: ['amount'], ledger_entries: ['debit', 'credit'], bank_accounts: ['opening_balance', 'current_balance'], cash_accounts: ['opening_balance', 'current_balance'], account_transactions: ['amount'] };
const SKIP_IN_FINGERPRINT = { bookings: ['paid_amount'], invoices: ['paid_amount', 'status'], bank_accounts: ['current_balance'], cash_accounts: ['current_balance'] };
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

function canonical(v) { if (v === null || v === undefined) return 'null'; if (typeof v === 'number') return Number.isFinite(v) ? String(r2(v) === v ? v : v) : 'null'; if (typeof v === 'boolean') return v ? '1' : '0'; return JSON.stringify(String(v)); }
function rowHash(table, cols) {
  const skip = new Set(SKIP_IN_FINGERPRINT[table] || []); const keys = Object.keys(cols).filter((k) => !skip.has(k)).sort();
  return BigInt(`0x${crypto.createHash('sha256').update(keys.map((k) => `${k}=${canonical(cols[k])}`).join('\u0001')).digest('hex').slice(0, 14)}`);
}
/** Order-independent: the sum of the row hashes. */
function fingerprint(table, rows) { let sum = 0n; for (const r of rows) sum = (sum + rowHash(table, r.cols)) % (1n << 56n); return sum.toString(16).padStart(14, '0'); }

/** rows: { table: [{ cols, fk }] } -> the numbers to compare. `fkOf(table, row)` returns the customer reference of a ledger row (local id or central UUID - only used for grouping). */
function buildSnapshot(rows, { customerRef }) {
  const out = { counts: {}, fingerprints: {}, money: {}, customerBalances: [], accountBalances: [] };
  for (const t of SYNCED_TABLES) {
    const list = rows[t] || []; out.counts[t] = list.length; out.fingerprints[t] = fingerprint(t, list);
    if (MONEY[t]) { out.money[t] = {}; for (const c of MONEY[t]) out.money[t][c] = r2(list.reduce((n, r) => n + (Number(r.cols[c]) || 0), 0)); }
  }
  const byDir = {}; for (const r of rows.account_transactions || []) { const d = String(r.cols.direction || ''); byDir[d] = r2((byDir[d] || 0) + (Number(r.cols.amount) || 0)); } out.money.account_transactions_by_direction = byDir;
  const led = new Map(); for (const r of rows.ledger_entries || []) { const k = customerRef(r); led.set(k, (led.get(k) || 0) + (Number(r.cols.debit) || 0) - (Number(r.cols.credit) || 0)); }
  out.customerBalances = [...led.values()].map(r2).sort((a, b) => a - b);
  out.accountBalances = [...(rows.bank_accounts || []).map((r) => ['Bank', r.cols.opening_balance, r.cols.current_balance]), ...(rows.cash_accounts || []).map((r) => ['Cash', r.cols.opening_balance, r.cols.current_balance])].map(([k, o, c]) => `${k}:${r2(o)}:${r2(c)}`).sort();
  return out;
}

/** The audit written by the desktop tool: { snapshot, references: { table: { column: parentTable } }, poly: { table: [{ idCol, typeCol, targets }] } }.
 *  `central` = { table: [{ sync_id, cols, fk }] } read from the central database. -> { passed, checks[] } */
function verify(audit, central, { tolerance = 0.01 } = {}) {
  const checks = []; const add = (name, ok, expected, actual) => checks.push({ name, ok: !!ok, ...(ok ? {} : { expected, actual }) });
  const actual = buildSnapshot(central, { customerRef: (r) => (r.fk && r.fk.customer_id) || 'none' }); const exp = audit.snapshot;
  for (const t of SYNCED_TABLES) {
    add(`${t}: record count`, exp.counts[t] === actual.counts[t], exp.counts[t], actual.counts[t]);
    if (exp.counts[t] === actual.counts[t]) add(`${t}: content fingerprint`, exp.fingerprints[t] === actual.fingerprints[t], exp.fingerprints[t], actual.fingerprints[t]);
    for (const c of MONEY[t] || []) { const e = exp.money[t][c]; const a = actual.money[t][c]; add(`${t}.${c}: total`, Math.abs(e - a) <= tolerance, e, a); }
  }
  const dirs = new Set([...Object.keys(exp.money.account_transactions_by_direction || {}), ...Object.keys(actual.money.account_transactions_by_direction)]);
  for (const k of dirs) { const e = (exp.money.account_transactions_by_direction || {})[k] || 0; const a = actual.money.account_transactions_by_direction[k] || 0; add(`account_transactions: total for "${k}"`, Math.abs(e - a) <= tolerance, e, a); }
  add('customer ledger balances (every customer)', exp.customerBalances.length === actual.customerBalances.length && exp.customerBalances.every((v, i) => Math.abs(v - actual.customerBalances[i]) <= tolerance), exp.customerBalances.slice(0, 5), actual.customerBalances.slice(0, 5));
  add('bank and cash account balances', JSON.stringify(exp.accountBalances) === JSON.stringify(actual.accountBalances), exp.accountBalances, actual.accountBalances);
  // references: every foreign key points at a record that exists in the central copy
  const ids = {}; for (const t of SYNCED_TABLES) ids[t] = new Set((central[t] || []).map((r) => r.sync_id)); const broken = [];
  for (const [t, cols] of Object.entries(audit.references || {})) for (const r of central[t] || []) for (const [col, parent] of Object.entries(cols)) { const v = r.fk && r.fk[col]; if (v && !(ids[parent] && ids[parent].has(v))) broken.push(`${t}.${col} -> ${parent}`); }
  for (const [t, list] of Object.entries(audit.poly || {})) for (const r of central[t] || []) for (const p of list) { const v = r.fk && r.fk[p.idCol]; const target = p.targets[r.cols[p.typeCol]]; if (v && !(target && ids[target] && ids[target].has(v))) broken.push(`${t}.${p.idCol} (${r.cols[p.typeCol]})`); }
  add('every reference points at an existing record', broken.length === 0, [], [...new Set(broken)].slice(0, 10));
  const failed = checks.filter((c) => !c.ok); return { passed: failed.length === 0, checks, summary: failed.length ? `${failed.length} of ${checks.length} checks FAILED` : `all ${checks.length} checks passed` };
}
module.exports = { SYNCED_TABLES, MONEY, SKIP_IN_FINGERPRINT, buildSnapshot, verify, fingerprint, rowHash, r2 };
