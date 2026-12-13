const { getDb } = require('../../src/database/db');
const { round2 } = require('./money');

/**
 * Credit limits are a WARNING, not a block: the agency decides whether to go over. 0 / empty means no limit.
 * Customer exposure = unpaid balance on non-cancelled invoices. Supplier exposure = unpaid balance on supplier bills.
 */
function customerExposure(customerId) {
  return round2(getDb().prepare("SELECT COALESCE(SUM(remaining_amount),0) AS s FROM invoices WHERE customer_id = ? AND status NOT IN ('Cancelled','Paid')").get(customerId).s);
}
function supplierExposure(supplierId) {
  return round2(getDb().prepare("SELECT COALESCE(SUM(remaining_amount),0) AS s FROM supplier_invoices WHERE supplier_id = ? AND status != 'Paid'").get(supplierId).s);
}

function build(kind, name, limit, exposure) {
  const lim = Number(limit || 0);
  const over = lim > 0 && exposure > lim + 0.004;
  return {
    kind, limit: lim, exposure, available: lim > 0 ? round2(lim - exposure) : null, exceeded: over,
    message: over ? `${name} is over the credit limit: owes ${exposure} against a limit of ${lim} (over by ${round2(exposure - lim)}).` : null
  };
}

function checkCustomer(customerId) {
  const c = getDb().prepare('SELECT full_name, credit_limit FROM customers WHERE id = ?').get(customerId);
  if (!c) return null;
  return build('customer', c.full_name, c.credit_limit, customerExposure(customerId));
}
function checkSupplier(supplierId) {
  const s = getDb().prepare('SELECT name, credit_limit FROM suppliers WHERE id = ?').get(supplierId);
  if (!s) return null;
  return build('supplier', s.name, s.credit_limit, supplierExposure(supplierId));
}

module.exports = { checkCustomer, checkSupplier, customerExposure, supplierExposure };
