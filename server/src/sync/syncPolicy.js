/**
 * Who may read / write which synced table, and which columns a person may never receive.
 * All checks use the principal the server loaded from ITS OWN database (never anything the client sent).
 *
 * Rules are "any of these modules" lists. Side-effect tables list the modules whose actions legitimately create them: taking a payment (payments.create)
 * also writes a ledger line, an account transaction and moves the bank balance, so a payment-taker must be allowed to send those without owning the
 * Ledger or Accounts modules. Likewise a table is READABLE by the modules that need it to resolve their own references (a payment points at a bank
 * account), otherwise a person who may see payments would never be able to apply them.
 */
const A = (...m) => m;
// An entry is "module" (the usual verb for the operation: insert=create, update/inc=edit, delete=delete) or "module:verb" when a different action
// legitimately causes the change (taking a payment = payments:create moves a bank balance and an invoice's paid amount).
const MONEY_IN = ['payments:create', 'supplier_payments:create', 'expenses:create', 'refunds:create', 'accounting:create'];
const TABLES = {
  customers: { view: A('customers', 'bookings', 'invoices', 'payments', 'ledger', 'quotations', 'refunds'), insert: A('customers'), update: A('customers'), delete: A('customers') },
  bookings: { view: A('bookings', 'invoices', 'payments', 'refunds'), insert: A('bookings'), update: A('bookings'), inc: A('bookings', 'payments:create', 'invoices:create', 'invoices:edit', 'refunds:create'), delete: A('bookings') },
  invoices: { view: A('invoices', 'payments', 'ledger', 'refunds'), insert: A('invoices'), update: A('invoices'), inc: A('invoices', 'invoices:create', 'payments:create', 'refunds:create'), delete: A('invoices') },
  invoice_items: { view: A('invoices'), insert: A('invoices'), update: A('invoices'), delete: A('invoices') },
  payments: { view: A('payments', 'ledger', 'refunds', 'accounting'), insert: A('payments'), financial: true },
  ledger_entries: { view: A('ledger', 'accounting'), insert: A('ledger', 'payments:create', 'invoices:create', 'invoices:edit', 'refunds:create', 'accounting:create'), financial: true },
  bank_accounts: { view: A('bank_accounts', 'payments', 'supplier_payments', 'expenses', 'refunds', 'accounting'), insert: A('bank_accounts'), update: A('bank_accounts'), inc: A('bank_accounts', ...MONEY_IN), delete: A('bank_accounts') },
  cash_accounts: { view: A('cash_accounts', 'payments', 'supplier_payments', 'expenses', 'refunds', 'accounting'), insert: A('cash_accounts'), update: A('cash_accounts'), inc: A('cash_accounts', ...MONEY_IN), delete: A('cash_accounts') },
  account_transactions: { view: A('bank_accounts', 'cash_accounts', 'accounting', 'payments'), insert: A('bank_accounts:create', 'cash_accounts:create', ...MONEY_IN), financial: true }
};

// Cost / profit / supplier columns (same sets as the desktop app's response filter, electron/ipc/redaction.js).
const PROFIT_KEYS = new Set(['cost', 'cost_source', 'cost_actual', 'cost_estimated', 'profit', 'gross_profit', 'total_cost', 'cost_breakdown', 'margin_percent', 'estimated_cost', 'estimated_profit', 'estimated_margin_percent', 'estimated_profit_per_booking', 'actual_supplier_cost', 'actual_profit', 'expenses', 'cost_price', 'expected_profit', 'adult_cost', 'child_cost', 'infant_cost']);
const SUPPLIER_KEYS = new Set(['supplier_id', 'supplier_name']);

const knows = (tbl) => Object.prototype.hasOwnProperty.call(TABLES, tbl);
const isFinancial = (tbl) => !!(TABLES[tbl] && TABLES[tbl].financial);
const VERB = { insert: 'create', update: 'edit', inc: 'edit', delete: 'delete' };
const allows = (auth, p, specs, defaultVerb) => specs.some((spec) => { const [m, v] = String(spec).split(':'); return auth.can(p, m, v || defaultVerb); });
const canView = (auth, p, tbl) => knows(tbl) && allows(auth, p, TABLES[tbl].view, 'view');
const canWrite = (auth, p, tbl, op) => !!(knows(tbl) && VERB[op] && TABLES[tbl][op] && allows(auth, p, TABLES[tbl][op], VERB[op]));

/** Removes the columns this person may not see (their key is simply absent, so a later edit of the row never touches them). */
function stripColumns(auth, p, cols) {
  if (!cols) return cols;
  const seeProfit = auth.hasCapability(p, 'view_profit'); const seeSupplier = auth.hasCapability(p, 'view_supplier_costs');
  const out = {};
  for (const [k, v] of Object.entries(cols)) { if (PROFIT_KEYS.has(k) && !seeProfit) continue; if (SUPPLIER_KEYS.has(k) && !seeSupplier) continue; out[k] = v; }
  return out;
}
const stripFk = (auth, p, fk) => (fk && !auth.hasCapability(p, 'view_supplier_costs') ? Object.fromEntries(Object.entries(fk).filter(([k]) => !SUPPLIER_KEYS.has(k))) : fk);

module.exports = { TABLES, PROFIT_KEYS, SUPPLIER_KEYS, knows, isFinancial, canView, canWrite, stripColumns, stripFk };
