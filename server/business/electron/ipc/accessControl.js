// Handler permissions. See redaction.js for field restrictions.
const { PERMISSION_MODULES } = require('../services/permissionModules');
const { VOUCHER_TYPES } = require('../services/voucherDesign');

// Voucher Management: each voucher type is guarded by the module that owns the records behind it (Umrah vouchers need Umrah, receipts need Payments ...).
const VOUCHER_MODULE = Object.fromEntries(VOUCHER_TYPES.map((t) => [t.key, t.module]));

const LABELS = Object.fromEntries(PERMISSION_MODULES.map((m) => [m.key, m.label]));

const PUBLIC = new Set(['auth:login', 'auth:logout']);

const EMAIL_SETTINGS_VIEW = new Set(['email:getSettings', 'email:getAiSettings']);
const EMAIL_SETTINGS_EDIT = new Set(['email:saveAccount', 'email:saveCompany', 'email:saveTimezone', 'email:testConnection', 'email:sendTest',
  'email:diagnoseConnection', 'email:checkLibraries', 'email:applySuggestedPort', 'email:startGoogleSignIn', 'email:saveInboxSettings', 'email:saveAiSettings', 'email:listAiModels', 'email:testAi',
  'email:saveIntervals', 'email:saveMaxRetries', 'email:runAutomationNow',
  'email:setAutomationMaster', 'email:setAutomationCategory', 'email:setAutomationRule', 'email:setAutomationRuleApproval', 'email:setAutomationMode']);
const EMAIL_MODULE_VIEW = new Set(['email:deskOptions', 'email:getInbox', 'email:syncInbox', 'email:listInbox', 'email:getInboxMessage', 'email:inboxSaveAttachment', 'email:reportSummary', 'email:reportLogs', 'email:reportCategories', 'email:listPending', 'email:pendingCount', 'email:getPending', 'email:getAutomationStatus', 'email:getPreference', 'email:getAiOptions', 'email:getAutomation', 'email:automationHistory', 'email:listMessages', 'email:listLogs', 'email:getMessage', 'email:listTemplates', 'email:previewTemplate']);
// Approving / rejecting / editing a pending email is a day-to-day action (create right); the settings behind automation stay Settings rights.
const EMAIL_MODULE_CREATE = new Set(['email:inboxSetRead', 'email:inboxSetStarred', 'email:inboxArchive', 'email:inboxDelete', 'email:inboxPrepareReply', 'email:inboxPrepareForward', 'email:attachDocumentPdf', 'email:updatePending', 'email:rejectPending', 'email:regeneratePending', 'email:approvePending', 'email:approveSelected', 'email:setPreference', 'email:aiGenerate', 'email:aiTransform',
  'email:saveDraft', 'email:deleteDraft', 'email:send', 'email:resend', 'email:retry', 'email:prepareReply', 'email:prepareForward',
  'email:applyTemplate', 'email:fillPlaceholders', 'email:pickAttachments', 'email:removeAttachment', 'email:saveAttachmentAs']);
// The emergency pause is deliberately a lower right than the other automation switches: anyone who can edit email may stop automation quickly.
const EMAIL_MODULE_EDIT = new Set(['email:saveTemplate', 'email:duplicateTemplate', 'email:setTemplateEnabled', 'email:setTemplateDefault', 'email:assignTemplate']);
const EMAIL_MODULE_DELETE = new Set(['email:deleteTemplate']);

// prefix -> module key (or a special marker). Longest prefix wins.
const PREFIX_MODULE = {
  'dashboard:': 'dashboard',
  'calendar:': 'travel_calendar',
  'customer360:': 'customers',
  'supplier360:': 'suppliers',
  'package360:': 'packages',
  'passportAlerts:': 'customers',
  'airlines:': 'flights',
  'cancellations:': 'bookings',
  'supplierSettlements:': 'supplier_payments',
  'cancellationPolicy:': 'suppliers',
  'bookingDossier:': 'bookings',
  'vouchers:': 'bookings',
  'customers:': 'customers',
  'umrah:': 'umrah',
  'hajj:': 'hajj',
  'tours:': 'tours',
  'tourDays:': 'tours',
  'tourCosting:': 'tours',
  'bookings:': 'bookings',
  'bookings:upcomingTravel': 'upcoming_travel',
  'flights:': 'flights',
  'hotels:': 'hotels',
  'hotelMaster:': 'hotels',
  'visa:': 'visa',
  'visaFees:': 'visa',
  'approvals:': 'dashboard',
  'transportation:': 'transportation',
  'invoiceTemplates:': 'invoice_templates',
  'invoices:': 'invoices',
  'payments:': 'payments',
  'advances:': 'payments',
  'refunds:': 'refunds',
  'ledger:': 'ledger',
  'expenses:': 'expenses',
  'documents:': 'documents',
  'reports:': 'reports',
  'customReports:': 'reports',
  'reportHistory:': 'reports',
  'auditLogs:': 'audit_logs',
  'voided:': 'audit_logs',
  'suppliers:': 'suppliers',
  'supplierLedger:': 'supplier_ledger',
  'supplierAdvances:': 'supplier_payments',
  'supplierInvoices:': 'supplier_invoices',
  'creditNotes:': 'invoices',
  'supplierCreditNotes:': 'supplier_invoices',
  'supplierPayments:': 'supplier_payments',
  'supplierReports:': 'supplier_reports',
  'accounting:': 'accounting',
  'tickets:': 'flights',
  'leads:': 'leads',
  'travellers:': 'travellers',
  'followups:': 'followups',
  'quotations:': 'quotations',
  'packages:': 'packages',
  'otherServices:': 'other_services',
  'tasks:': 'tasks',
  'deadlines:': 'deadlines',
  'users:': 'staff',
  'roles:': 'staff',
  'permissions:': 'staff',
  'capabilities:': 'staff',
  'backup:': 'backup',
  'currency:': 'settings',
  'agents:': 'agents',
  'commissions:': 'commissions',
  'financialStatements:': 'financial_statements',
  'periodLock:': 'financial_statements'
};

// Open to every signed-in user (personal or app-wide, non-sensitive).
const AUTH_ONLY_PREFIXES = ['search:', 'savedFilters:', 'notifications:', 'reportExport:'];
const AUTH_ONLY_CHANNELS = new Set(['settings:getAll', 'auth:changePassword', 'auth:session', 'auth:revalidate', 'currency:get', 'currency:list', 'staff:overview']);
// While a person still has to replace the default password, only these work (so nothing else can be reached before that).
const ALLOWED_BEFORE_PASSWORD_CHANGE = new Set(['auth:changePassword', 'auth:logout', 'auth:session', 'settings:getAll', 'currency:get']);

// Office Staff (staff:*): who may even ask; the staff directory and the SERVER apply their own rules on top (no escalation, Owner protected).
const STAFF_CHANNELS = {
  'staff:list': ['staff', 'view'], 'staff:roles': ['staff', 'view'], 'staff:sessions': ['staff', 'view'], 'staff:devices': ['staff', 'view'], 'staff:activity': ['staff', 'view'],
  'staff:create': ['staff', 'create'], 'staff:createRole': ['staff', 'create'], 'staff:registerPending': ['staff', 'create'],
  'staff:update': ['staff', 'edit'], 'staff:changeRole': ['staff', 'edit'], 'staff:setActive': ['staff', 'edit'], 'staff:resetPassword': ['staff', 'edit'], 'staff:revokeSessions': ['staff', 'edit'],
  'staff:unlock': ['staff', 'edit'], 'staff:revokeDevice': ['staff', 'edit'], 'staff:updateRole': ['staff', 'edit'], 'staff:link': ['staff', 'edit'], 'staff:setSecurity': ['staff', 'edit']
};
const NOT_WHILE_OFFLINE = new Set(['backup:restore', 'dataReset:run', 'sync:enable', 'sync:disable', 'staff:setSecurity', 'staff:createRole', 'staff:updateRole', 'staff:link', 'staff:revokeDevice']);

const CAPABILITY_PREFIXES = {
  'ledger:': 'export_reports', 'supplierLedger:': 'export_reports', 'supplierReports:': 'export_reports', 'reports:': 'export_reports',
  'customReports:': 'export_reports', 'financialStatements:': 'export_reports'
};
const EXPORT_VERBS = new Set(['exportPdf', 'exportCsv', 'exportExcel', 'print']);

const DELETE_VERBS = new Set(['delete', 'remove', 'void', 'removeRoom', 'removeDocument', 'ruleRemove', 'priceRemove', 'removeHotel', 'removeRate', 'removeAllotment']);
const CREATE_VERBS = new Set(['create', 'createCredit', 'createDebit', 'createAllocated', 'recordEvent', 'backfill', 'createRoom', 'addDocument', 'assign', 'copyFrom', 'createHotel', 'addRate', 'addAllotment', 'add', 'upload', 'generate', 'duplicate', 'createFromBooking', 'createForBooking', 'convertToCustomer', 'convertToBooking', 'applyToInvoice', 'addNote', 'markStatus', 'addReminder', 'record', 'deposit', 'withdraw', 'transfer']);
const EDIT_VERBS = new Set(['reschedule', 'applyPrice', 'importFromPackage', 'syncVisaStatus', 'setFlight', 'clearFlight', 'setStatus', 'markReady', 'clearReady', 'save', 'update', 'cancel', 'rename', 'setDefault', 'reverseApplication', 'reverse', 'revise', 'reversePayment', 'resetPassword', 'setMany', 'set', 'uploadImage', 'removeImage', 'setAutoEnabled', 'restore', 'relaunch', 'chooseFolder', 'create_backup', 'approve', 'pay', 'setManualLock', 'updateRoom', 'updateDocument', 'reject', 'ruleSave', 'priceSave', 'setAutoEncryption', 'updateHotel', 'updateRate', 'updateAllotment', 'unassign', 'setLeader', 'clearLeader', 'closeYear', 'reopenLastClose']);

// Dropdown feeders: channel -> [ [module, action], ... ] ANY of which is enough.
const LENIENT_LOOKUPS = {
  'bankAccounts:list': [['bank_accounts', 'view'], ['payments', 'create'], ['expenses', 'create'], ['refunds', 'create'], ['supplier_payments', 'create'], ['commissions', 'edit']],
  'cashAccounts:list': [['cash_accounts', 'view'], ['payments', 'create'], ['expenses', 'create'], ['refunds', 'create'], ['supplier_payments', 'create'], ['commissions', 'edit']],
  'agents:options': [['agents', 'view'], ['bookings', 'create'], ['bookings', 'edit'], ['commissions', 'create'], ['leads', 'create'], ['leads', 'edit']]
};

const CALENDAR_SOURCE_MODULE = { flight: 'flights', hotel_in: 'hotels', hotel_out: 'hotels', transport: 'transportation', deadline: 'deadlines', followup: 'followups', task: 'tasks', inv_due: 'invoices', sinv_due: 'supplier_invoices' };
/** Which module owns the record behind a Travel Calendar event key ("flight:12", "group_dep:hajj:3", "manual:5"); null = the calendar's own manual events. */
function calendarSourceModule(key) {
  const parts = String(key || '').split(':');
  if (parts[0] === 'group_dep' || parts[0] === 'group_ret') return parts[1] === 'hajj' ? 'hajj' : 'umrah';
  return CALENDAR_SOURCE_MODULE[parts[0]] || null;
}

function longestPrefixModule(channel) {
  let best = null;
  for (const p of Object.keys(PREFIX_MODULE)) {
    if (channel.startsWith(p) && (!best || p.length > best.length)) best = p;
  }
  return best ? PREFIX_MODULE[best] : null;
}

function actionFor(channel) {
  if(channel==='groupOps:assign'||channel==='groupOps:unassign')return 'edit';
  const verb = channel.slice(channel.lastIndexOf(':') + 1);
  const isMembership = /:(passengers|pilgrims|travellers):/.test(channel) || channel.startsWith('travellers:bookings:');
  if (isMembership) return verb === 'remove' ? 'edit' : verb.startsWith('add') ? 'create' : 'view';
  // Report history/templates: Managers (create+edit, no delete) manage their own saved reports today.
  if (channel.startsWith('reportHistory:')) {
    if (verb === 'remove') return 'edit';
    if (verb === 'create' || verb === 'record') return 'create';
    return 'view';
  }
  if (channel.startsWith('commissions:')) {
    if (verb === 'create') return 'create';
    if (verb === 'update' || verb === 'approve' || verb === 'pay' || verb === 'reversePayment' || verb === 'cancel') return 'edit';
    return 'view';
  }
  if (DELETE_VERBS.has(verb)) return 'delete';
  if (CREATE_VERBS.has(verb)) return 'create';
  if (EDIT_VERBS.has(verb)) return 'edit';
  return 'view';
}

/** Which module(s) an accounts:* call touches - it depends on the Bank/Cash type passed in. */
function accountModules(channel, args) {
  const mod = (t) => (t === 'Bank' ? 'bank_accounts' : t === 'Cash' ? 'cash_accounts' : null);
  const verb = channel.slice(channel.lastIndexOf(':') + 1);
  const a0 = args[0];
  let types = [];
  if (verb === 'get' || verb === 'update' || verb === 'delete' || verb === 'create') types = [a0];
  else if (verb === 'deposit' || verb === 'withdraw') types = [a0 && a0.account_type];
  else if (verb === 'transfer') types = [a0 && a0.from_type, a0 && a0.to_type];
  const mods = types.map(mod);
  if (!mods.length || mods.some((m) => !m)) return null; // malformed -> deny
  return [...new Set(mods)];
}

/**
 * Describes what a channel requires. Returns:
 *   { public: true } | { authOnly: true } | { any: [[module, action], ...] } | { all: [[module, action], ...], capability? } | null (unmapped)
 */
function requirementFor(channel, args = []) {
  if (channel==='expiry:list') return {any:[['customers','view'],['visa','view'],['documents','view']]};
  if (channel==='visa:saveTracking') return {all:[['visa','edit']]};
  if (channel==='hotels:stay') return {all:[['hotels','edit']]};
  if (channel==='documents:setExpiry') return {all:[['documents','edit']]};
  if(channel.startsWith('supplier360:')){
    const part=channel.split(':')[1];
    const m={invoices:'supplier_invoices',payments:'supplier_payments',bookings:'bookings',services:'bookings'}[part];
    if(m)return {all:[['suppliers','view'],[m,'view']],capability:'view_supplier_costs'};
  }
  if(channel==='customer360:bookings')return {all:[['customers','view'],['bookings','view']]};
  if(channel==='supplierInvoices:services')return {all:[['supplier_invoices','view'],['bookings','view']],capability:'view_supplier_costs'};
  if(channel==='supplierInvoices:link')return {all:[['supplier_invoices','edit'],['bookings','view']],capability:'view_supplier_costs'};
  if(['cancellations:statement','cancellations:statementPrint','cancellations:statementPdf'].includes(channel)){
    return {all:[['bookings','view']],any:[['payments','view'],['refunds','view']]};
  }
  if(channel==='departures:desk'||channel==='payroll:desk')return {ownerOnly:true};
  if(channel==='accounting:periodReport')return {all:[['financial_statements','view'],['accounting','view']],capability:'view_profit'};
  if(channel==='accounting:chart')return {all:[['accounting','view']]};
  if(channel==='accounting:saveChart')return {all:[['accounting','edit']]};
  if(channel==='accounting:bankCheck')return {all:[['bank_accounts','view'],['financial_statements','view']]};
  if(channel==='accounting:recordCheck')return {all:[['bank_accounts','edit'],['financial_statements','view']]};
  if (channel === 'accounting:dailyAI') return { all:[['accounting','view'],['financial_statements','view']], capability:'view_profit' };
  if (channel === 'travel:duplicate') return { any:[['customers','create'],['customers','edit'],['travellers','create'],['travellers','edit']] };
  if (channel === 'travel:extract') {
    const target = args[0]?.target;
    if (!['customers','travellers','leads','bookings','quotations','flights','visa'].includes(target)) return null;
    return { any: [[target,'create'], [target,'edit']] };
  }
  if (PUBLIC.has(channel)) return { public: true };
  if (AUTH_ONLY_CHANNELS.has(channel)) return { authOnly: true };
  if (LENIENT_LOOKUPS[channel]) return { any: LENIENT_LOOKUPS[channel] };
  if (channel.startsWith('staff:')) { const r = STAFF_CHANNELS[channel]; return r ? { all: [r] } : null; }
  if (channel.startsWith('email:')) {
    // Pausing automation is open to anyone who can edit email (fast and safe); RELEASING the pause is a Settings right, like the other switches.
    if (channel === 'email:setAutomationPaused') return { all: [args && args[0] ? ['email', 'edit'] : ['settings', 'edit']] };
    if (EMAIL_SETTINGS_VIEW.has(channel)) return { all: [['settings', 'view']] };
    if (EMAIL_SETTINGS_EDIT.has(channel)) return { all: [['settings', 'edit']] };
    if (channel==='email:exportLogsCsv') return {all:[['email','view']],capability:'export_reports'};
    if (EMAIL_MODULE_VIEW.has(channel)) return { all: [['email', 'view']] };
    if (EMAIL_MODULE_CREATE.has(channel)) return { all: [['email', 'create']] };
    if (EMAIL_MODULE_EDIT.has(channel)) return { all: [['email', 'edit']] };
    if (EMAIL_MODULE_DELETE.has(channel)) return { all: [['email', 'delete']] };
    return null;
  }
  if (['accounts:previewMethod','accounts:correctMethod','accounts:previewPaymentMove','accounts:movePayment','accounts:unlinked','accounts:previewLink','accounts:linkPayment','accounts:previewCorrection','accounts:correctLink'].includes(channel)) return {ownerOnly:true};
  if (channel.startsWith('accounts:')) {
    const mods = accountModules(channel, args);
    if (!mods) return { deny: 'That request was not understood.' };
    const action = actionFor(channel);
    // Adding an account is a create; moving money in/out/between accounts is an edit of those accounts.
    const verb = channel.slice(channel.lastIndexOf(':') + 1);
    const needed = verb === 'deposit' || verb === 'withdraw' || verb === 'transfer' ? 'edit' : action;
    return { all: mods.map((m) => [m, needed]) };
  }
  // A hotel's rate card is what the hotel charges the agency, i.e. supplier cost: same capability as other supplier costs.
  if (['hotelMaster:rates', 'hotelMaster:quote', 'hotelMaster:addRate', 'hotelMaster:updateRate', 'hotelMaster:removeRate'].includes(channel)) {
    return { all: [['hotels', actionFor(channel)]], capability: 'view_supplier_costs' };
  }
  if (channel === 'calendar:reschedule' || channel === 'calendar:setStatus' || channel === 'calendar:delete') {
    const action = actionFor(channel);
    const all = [['travel_calendar', action]];
    const mod = calendarSourceModule(args[0]);
    if (mod) all.push([mod, action === 'delete' ? 'delete' : 'edit']);
    return { all };
  }
  if (channel === 'calendar:addReminder') return { all: [['travel_calendar', 'create'], ['followups', 'create']] };
  if (channel === 'approvals:decide' || channel === 'approvals:setConfig') return { all: [['dashboard', 'view']], capability: 'approve_requests' };
  if (channel.startsWith('groupOps:')) {
    // Umrah and Hajj staff only reach their own group type. Channels that carry just a room / document id could belong to either.
    const a0 = args[0];
    const type = typeof a0 === 'string' ? a0 : a0 && typeof a0 === 'object' ? a0.group_type : null;
    const mods = type === 'Umrah' ? ['umrah'] : type === 'Hajj' ? ['hajj'] : null;
    const action = actionFor(channel);
    const req = mods ? { all: mods.map((m) => [m, action]) } : { any: [['umrah', action], ['hajj', action]] };
    if(channel==='groupOps:setFlight'){
      if(!mods)return {deny:'Select the group type.'};
      req.all.push(['flights','view']);
      if(args[3]?.allocate!==false)req.all.push(['flights','create']);
    }
    if (channel === 'groupOps:profit') req.capability = 'view_profit';
    return req;
  }
  if (channel.startsWith('bankAccounts:') || channel.startsWith('cashAccounts:')) return null; // only the lenient list above exists
  if (AUTH_ONLY_PREFIXES.some((p) => channel.startsWith(p))) {
    if (channel.startsWith('reportExport:')) return { authOnly: true, capability: 'export_reports' };
    return { authOnly: true };
  }
  if (channel.startsWith('profit:')) return { all: [['expenses', 'view']], capability: 'view_profit' };
  if (channel.startsWith('settings:')) return { all: [['settings', 'edit']] };
  if (channel.startsWith('backup:') || channel.startsWith('dataReset:')) {
    const verb = channel.slice(channel.lastIndexOf(':') + 1);
    // Deleting everything is also limited to an Admin inside resetService, on top of this permission.
    return { all: [['backup', verb === 'getInfo' || verb === 'getConfig' || verb === 'preview' ? 'view' : 'edit']] };
  }
  if (channel.startsWith('voucherCenter:')) {
    const verb = channel.slice(channel.lastIndexOf(':') + 1);
    if (verb === 'types') return { authOnly: true };
    if (verb === 'counts') return { any: Object.values(VOUCHER_MODULE).map((m) => [m, 'view']) };   // the handler hides the types the person cannot view
    if (!['list', 'preview', 'print', 'pdf'].includes(verb)) return null;
    const a0 = args[0];
    const mod = VOUCHER_MODULE[typeof a0 === 'string' ? a0 : a0 && typeof a0 === 'object' ? a0.type : null];
    if (!mod) return { deny: 'That voucher type was not recognised.' };
    return { all: [[mod, 'view']] };
  }
  if (channel.startsWith('team:')) {       // chat / notifications / attendance: the SERVER decides what each person may do and see, so any signed-in person may use these channels
    const verb = channel.slice('team:'.length);
    if (['call', 'send', 'outbox', 'retry', 'discard', 'flush', 'draftGet', 'draftSet', 'sendFile', 'saveFile', 'start', 'stop', 'typing', 'status', 'attendance', 'attendanceAccept', 'attendanceBreak'].includes(verb)) return { authOnly: true };
    return null;
  }
  const module = longestPrefixModule(channel);
  if (!module) return null;
  const req = { all: [[module, actionFor(channel)]] };
  const verb = channel.slice(channel.lastIndexOf(':') + 1);
  const capPrefix = Object.keys(CAPABILITY_PREFIXES).find((p) => channel.startsWith(p));
  if (capPrefix && EXPORT_VERBS.has(verb)) req.capability = CAPABILITY_PREFIXES[capPrefix];
  return req;
}

const ACTION_WORDS = { view: 'view', create: 'add to', edit: 'change', delete: 'delete from' };

/**
 * Returns null when allowed, otherwise the message to send back to the screen.
 * `user` is what sessionService.current() returns (or null).
 */
function authorize(channel, args, user) {
  const req = requirementFor(channel, args);
  if (req === null) return `Access to "${channel}" is not configured.`; // fail closed: an unmapped channel is never open
  if (req.public) return null;
  if (!user) return 'Your session has ended. Please sign in again.';
  if (user.mustChangePassword && !ALLOWED_BEFORE_PASSWORD_CHANGE.has(channel)) return 'You must change the default password before using the application.';
  if(req.ownerOnly && !user.isOwner)return 'Only the owner can perform this action.';
  if (req.deny) return req.deny;
  if ((user.mode === 'offline' || user.mode === 'pending') && NOT_WHILE_OFFLINE.has(channel)) return 'This needs a connection to the central server. It is not available while working offline.';
  const can = (m, a) => !!(user.permissions && user.permissions[m] && user.permissions[m][a]);
  if(channel==='bookings:create'&&Number(args?.[0]?.paid_amount)&&!can('payments','create'))return 'Opening receipts require payment creation permission.';
  if (req.any && !req.any.some(([m, a]) => can(m, a))) return 'You do not have permission to use this.';
  if (req.all) {
    for (const [m, a] of req.all) {
      if (!can(m, a)) return `You do not have permission to ${ACTION_WORDS[a]} ${LABELS[m] || m}.`;
    }
  }
  if (req.capability && !(user.capabilities && user.capabilities[req.capability])) {
    if (req.capability === 'export_reports') return 'Your role is not allowed to export reports.';
    if (req.capability === 'approve_requests') return 'Your role is not allowed to approve requests.';
    if (req.capability === 'view_supplier_costs') return 'Your role is not allowed to see supplier costs.';
    return 'Your role is not allowed to see profit figures.';
  }
  return null;
}

module.exports = { requirementFor, authorize, actionFor, PUBLIC };
