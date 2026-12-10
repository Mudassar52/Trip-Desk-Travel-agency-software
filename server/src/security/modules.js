/**
 * The permission modules of the desktop app (electron/services/permissionModules.js). The desktop file says why it is duplicated rather than
 * shared (CommonJS main process); a test in server/src/tests checks that the two lists never drift apart.
 */
const MODULES = ['dashboard', 'customers', 'bookings', 'umrah', 'hajj', 'tours', 'flights', 'hotels', 'visa', 'transportation', 'invoices', 'payments', 'ledger', 'expenses', 'documents', 'reports', 'staff', 'invoice_templates', 'settings', 'email', 'backup',
  'leads', 'travellers', 'followups', 'quotations', 'packages', 'other_services', 'tasks', 'deadlines', 'upcoming_travel', 'travel_calendar', 'suppliers', 'supplier_ledger', 'supplier_invoices', 'supplier_payments', 'supplier_reports', 'bank_accounts', 'cash_accounts', 'refunds', 'accounting', 'notifications', 'audit_logs', 'agents', 'commissions', 'financial_statements'];
module.exports = { MODULES };
