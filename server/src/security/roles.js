const { MODULES } = require('./modules');

/**
 * Role presets (the Owner can change any of them later; these are only the starting point). Eight roles from the master prompt.
 * Capabilities are the three "sensitive information" switches the desktop app already has, plus the chat/monitoring ones added by this upgrade.
 * Owner is special: implicit access to every module, including modules added in the future.
 */
const A = (v, c, e, d) => ({ view: v, create: c, edit: e, delete: d });
const ALL = A(1, 1, 1, 1); const VIEW = A(1, 0, 0, 0); const WORK = A(1, 1, 1, 0); const NONE = A(0, 0, 0, 0);

const set = (base, over) => Object.fromEntries(MODULES.map((m) => [m, over[m] || base]));
const MONEY = ['invoices', 'payments', 'ledger', 'expenses', 'refunds', 'accounting', 'supplier_ledger', 'supplier_invoices', 'supplier_payments', 'supplier_reports', 'bank_accounts', 'cash_accounts', 'reports', 'commissions', 'financial_statements'];
const SERVICES = ['customers', 'bookings', 'umrah', 'hajj', 'tours', 'flights', 'hotels', 'visa', 'transportation', 'travellers', 'quotations', 'packages', 'other_services', 'documents', 'leads', 'followups', 'agents'];
const only = (keys, perm, rest = {}) => Object.fromEntries([...keys.map((k) => [k, perm]), ...Object.entries(rest)]);

const ROLE_PRESETS = {
  Owner: { description: 'Full control of everything, including users, permissions and monitoring.', isOwner: true, permissions: set(ALL, {}), capabilities: ['view_profit', 'view_supplier_costs', 'export_reports', 'view_staff_monitoring', 'manage_chat', 'manage_attendance'] },
  Administrator: { description: 'Runs the system day to day, manages staff; cannot change Owner.', permissions: set(ALL, {}), capabilities: ['view_profit', 'view_supplier_costs', 'export_reports', 'view_staff_monitoring', 'manage_chat'] },
  Manager: { description: 'Supervises work, sees finances and staff monitoring; cannot manage system settings.', permissions: set(WORK, { ...only(MONEY, VIEW), staff: VIEW, settings: VIEW, backup: NONE, audit_logs: VIEW, tasks: ALL, deadlines: ALL }), capabilities: ['view_profit', 'view_supplier_costs', 'export_reports', 'view_staff_monitoring'] },
  'Booking Officer': { description: 'Creates and edits bookings and customer records; no payment deletion, no profit.', permissions: set(NONE, { dashboard: VIEW, ...only(SERVICES, WORK), invoices: WORK, payments: A(1, 1, 0, 0), tasks: WORK, deadlines: VIEW, upcoming_travel: VIEW, travel_calendar: VIEW, notifications: VIEW, email: WORK }), capabilities: [] },
  Accountant: { description: 'Manages payments and financial records; cannot manage staff or system settings.', permissions: set(NONE, { dashboard: VIEW, ...only(MONEY, WORK), customers: VIEW, bookings: VIEW, suppliers: WORK, notifications: VIEW, documents: VIEW, reports: WORK }), capabilities: ['view_profit', 'view_supplier_costs', 'export_reports'] },
  'Sales Agent': { description: 'Leads, quotations, follow-ups and customers; no finance.', permissions: set(NONE, { dashboard: VIEW, leads: WORK, followups: WORK, quotations: WORK, customers: WORK, packages: VIEW, travellers: VIEW, bookings: VIEW, notifications: VIEW, tasks: WORK }), capabilities: [] },
  'Operations Staff': { description: 'Flights, hotels, visas, transport and documents for confirmed bookings.', permissions: set(NONE, { dashboard: VIEW, bookings: VIEW, customers: VIEW, travellers: WORK, flights: WORK, hotels: WORK, visa: WORK, transportation: WORK, umrah: WORK, hajj: WORK, tours: WORK, documents: WORK, deadlines: VIEW, upcoming_travel: VIEW, travel_calendar: VIEW, tasks: WORK, notifications: VIEW }), capabilities: [] },
  'Read Only Staff': { description: 'Can look but not change anything; no finance.', permissions: set(NONE, only([...SERVICES, 'dashboard', 'deadlines', 'upcoming_travel', 'travel_calendar', 'tasks'], VIEW)), capabilities: [] }
};

module.exports = { ROLE_PRESETS, MODULES };
