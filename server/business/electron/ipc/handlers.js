const { ipcMain: electronIpc } = require('../../platform');
const accessControl = require('./accessControl');
const sessionService = require('../services/sessionService');
const redaction = require('./redaction');

const ipcMain = {
  handle(channel, listener) {
    electronIpc.handle(channel, async (event, ...args) => {

      let user = null;
      try { user = sessionService.current(); } catch (_) { user = null; }
      const denial = accessControl.authorize(channel, args, user);
      if (denial) return { ok: false, error: denial };
      return redaction.apply(channel, await listener(event, ...args), user);
    });
  }
};
const dashboardService = require('../services/dashboardService');
const customerService = require('../services/customerService');
const passportAlertService = require('../services/passportAlertService');
const supplierSettlementService = require('../services/supplierSettlementService');
const cancellationService = require('../services/cancellationService');
const airlineService = require('../services/airlineService');
const mrz = require('../services/mrz');
const cnicRules = require('../services/cnicRules');
const umrahService = require('../services/umrahService');
const hajjService = require('../services/hajjService');
const tourService = require('../services/tourService');
const bookingService = require('../services/bookingService');
const dataChecksService = require('../services/dataChecksService');
const readinessService = require('../services/readinessService');
const flightService = require('../services/flightService');
const hotelService = require('../services/hotelService');
const visaService = require('../services/visaService');
const transportationService = require('../services/transportationService');
const invoiceTemplateService = require('../services/invoiceTemplateService');
const invoiceService = require('../services/invoiceService');
const invoiceDraftService = require('../services/invoiceDraftService');
const quotationDocumentService = require('../services/quotationDocumentService');
const pdfService = require('../services/pdfService');
const paymentService = require('../services/paymentService');
const ledgerService = require('../services/ledgerService');
const expenseService = require('../services/expenseService');
const profitService = require('../services/profitService');
const documentService = require('../services/documentService');
const reportService = require('../services/reportService');
const exportService = require('../services/exportService');
const customReportService = require('../services/customReportService');
const reportHistoryService = require('../services/reportHistoryService');
const excelExportService = require('../services/excelExportService');
const settingsService = require('../services/settingsService');
const emailSettingsService = require('../services/emailSettingsService');
const emailProviderService = require('../services/emailProviderService');
const emailRepository = require('../services/emailRepository');
const emailComposeService = require('../services/emailComposeService');
const emailTemplateService = require('../services/emailTemplateService');
const emailAttachmentService = require('../services/emailAttachmentService');
const emailAiService = require('../services/emailAiService');
const emailApprovalService = require('../services/emailApprovalService');
const emailAutomationService = require('../services/emailAutomationService');
const emailScheduler = require('../services/emailScheduler');
const emailPreferenceService = require('../services/emailPreferenceService');
const emailReportService = require('../services/emailReportService');
const emailPdfService = require('../services/emailPdfService');
const emailInboxService = require('../services/emailInboxService');
const emailOAuthService = require('../services/emailOAuthService');
const emailDiagnosticsService = require('../services/emailDiagnosticsService');
const emailAutomationControlService = require('../services/emailAutomationControlService');
const auditLogService = require('../services/auditLogService');
const supplierService = require('../services/supplierService');
const supplierLedgerService = require('../services/supplierLedgerService');
const supplierInvoiceService = require('../services/supplierInvoiceService');
const supplierPaymentService = require('../services/supplierPaymentService');
const supplierReportService = require('../services/supplierReportService');
const leadService = require('../services/leadService');
const travellerService = require('../services/travellerService');
const followUpService = require('../services/followUpService');
const quotationService = require('../services/quotationService');
const packageService = require('../services/packageService');
const otherServiceService = require('../services/otherServiceService');
const taskService = require('../services/taskService');
const deadlineService = require('../services/deadlineService');
const calendarService = require('../services/calendarService');
const travelCalendarService = require('../services/travelCalendarService');
const customer360Service = require('../services/customer360Service');
const supplier360Service = require('../services/supplier360Service');
const package360Service = require('../services/package360Service');
const bookingDossierService = require('../services/bookingDossierService');
const voucherService = require('../services/voucherService');
const flightItineraryService = require('../services/flightItineraryService');
const advanceService = require('../services/advanceService');
const supplierAdvanceService = require('../services/supplierAdvanceService');

// Wraps a handler so thrown Error messages reach the renderer as readable
// text instead of an opaque "Error invoking remote method" string.
function safe(fn) {
  return async (...args) => {
    try {
      return { ok: true, data: await fn(...args) };
    } catch (err) {
      return { ok: false, error: err.message || 'Something went wrong.' };
    }
  };
}

// Report screens log what they produce to Report History (preview / PDF / CSV / print), so the history is complete.
function reportLogged(source, page, format, fn) {
  return safe(async (_e, ...args) => {
    const out = await fn(...args);
    if (!(out && out.saved === false)) {
      try { reportHistoryService.recordExport(args[0], { source, page, format, userId: (sessionService.current() || {}).id || null }); } catch (_) { /* history never blocks a report */ }
    }
    return out;
  });
}

/**
 * Registers all IPC handlers. As each phase adds a service
 * (customerService, bookingService, invoiceService, ...), require it
 * here and add its channels. Keep one channel per action, namespaced
 * by module, e.g. 'customers:list', 'customers:create'.
 */
function registerIpcHandlers() {
  const flow=require('../services/travelWorkflow');
  function serviceInput(input,kind){
    const p={...input},caps=sessionService.current().capabilities||{};
    if(!caps.view_supplier_costs)delete p.supplier_id;
    if(!caps.view_profit){
      for(const field of ['cost','adult_cost','child_cost','infant_cost'])delete p[field];
      if(kind==='visa')for(const field of ['selling_price','gov_fee','service_charge'])delete p[field];
    }
    return p;
  }
  ipcMain.handle('visa:tracking', safe((_e,...args) => (flow.tracking)(...args)));
  ipcMain.handle('visa:saveTracking', safe((_e,...args) => (flow.saveTracking)(...args)));
  ipcMain.handle('hotels:stay', safe((_e,...args) => (flow.stay)(...args)));
  ipcMain.handle('hotels:history', safe((_e,...args) => (id => flow.history('Hotel',id))(...args)));
  ipcMain.handle('documents:setExpiry', safe((_e,...args) => (flow.setExpiry)(...args)));
  ipcMain.handle('expiry:list', safe((_e,...args) => (flow.expiry)(...args)));

  ipcMain.handle('dashboard:getStats', safe((_e, range) => dashboardService.getStats(range)));
  ipcMain.handle('dashboard:getMonthlyFinancials', safe(() => dashboardService.getMonthlyFinancials()));

  ipcMain.handle('dashboard:getActionRequired', safe(() => dashboardService.getActionRequired()));
  ipcMain.handle('dashboard:getCharts', safe((_e, range) => dashboardService.getCharts(range)));
  ipcMain.handle('dashboard:getUpcomingPanels', safe(() => dashboardService.getUpcomingPanels()));
  ipcMain.handle('dashboard:getOperationsPanels', safe(() => dashboardService.getOperationsPanels()));
  ipcMain.handle('dashboard:getCalendarEvents', safe((_e, year, month) => dashboardService.getCalendarEvents(year, month)));

  // ---- Global Search (Phase 19) -------------------------------------------------
  const searchService = require('../services/searchService');
  ipcMain.handle('search:query', safe((_e, query) => searchService.search(query)));

  // ---- Notifications (Phase 19) -------------------------------------------------
  const notificationService = require('../services/notificationService');
  ipcMain.handle('notifications:list', safe((_e, params) => notificationService.list(params)));
  ipcMain.handle('notifications:unreadCount', safe(() => notificationService.unreadCount()));
  ipcMain.handle('notifications:markRead', safe((_e, id) => notificationService.markRead(id)));
  ipcMain.handle('notifications:markAllRead', safe(() => notificationService.markAllRead()));


  // ---- Email Management: foundation (Email project, Phase 1) ---------------------------------------------------
  // Credentials never leave the main process: getSettings returns only has_password-style flags, and every send/test runs here.
  const emailUser = () => { try { return sessionService.current(); } catch (_) { return null; } };
  const emailUserId = () => { try { const u = sessionService.current(); return u ? u.id : null; } catch (_) { return null; } };
  ipcMain.handle('email:deskOptions', safe(() => {
    const {timezone,account,accounts}=emailSettingsService.getSettings();
    const sender=a=>a && ({id:a.id,sender_name:a.sender_name,sender_email:a.sender_email});
    return {timezone,account:sender(account),accounts:accounts.map(sender)};
  }));
  ipcMain.handle('email:getSettings', safe(() => emailSettingsService.getSettings()));
  ipcMain.handle('email:saveAccount', safe((_e, payload) => emailSettingsService.saveAccount(payload, emailUserId())));
  ipcMain.handle('email:saveCompany', safe((_e, payload) => emailSettingsService.saveCompanyIdentity(payload, emailUserId())));
  ipcMain.handle('email:saveTimezone', safe((_e, tz) => emailSettingsService.saveTimezone(tz, emailUserId())));
  ipcMain.handle('email:testConnection', safe((_e,id) => emailProviderService.testConnection(emailUserId(),id)));
  ipcMain.handle('email:sendTest', safe((_e,to,id) => emailProviderService.sendTestEmail(to,emailUserId(),id)));
  ipcMain.handle('email:listMessages', safe((_e, params) => emailRepository.listMessages(params || {})));
  // Compose / drafts / sent (Phase 2)
  ipcMain.handle('email:saveDraft', safe((_e, payload) => emailComposeService.saveDraft(payload || {}, emailUserId())));
  ipcMain.handle('email:getMessage', safe((_e, id) => emailComposeService.detail(id)));
  ipcMain.handle('email:deleteDraft', safe((_e, id) => emailComposeService.deleteDraft(id, emailUserId())));
  ipcMain.handle('email:send', safe((_e, payload) => emailComposeService.send(payload || {}, emailUserId())));
  ipcMain.handle('email:resend', safe((_e, id, opts) => emailComposeService.resend(id, opts || {}, emailUserId())));
  ipcMain.handle('email:retry', safe((_e, id, opts) => emailComposeService.retry(id, opts || {}, emailUserId())));
  ipcMain.handle('email:prepareReply', safe((_e, id) => emailComposeService.prepareReply(id)));
  ipcMain.handle('email:prepareForward', safe((_e, id) => emailComposeService.prepareForward(id, emailUserId())));
  ipcMain.handle('email:fillPlaceholders', safe((_e, params) => emailComposeService.fillPlaceholders(params || {})));
  ipcMain.handle('email:applyTemplate', safe((_e, params) => emailComposeService.applyTemplate(params || {})));
  ipcMain.handle('email:pickAttachments', safe((_e, messageId) => emailAttachmentService.pickAndAdd(messageId)));
  ipcMain.handle('email:removeAttachment', safe((_e, attachmentId) => emailAttachmentService.remove(attachmentId)));
  ipcMain.handle('email:saveAttachmentAs', safe((_e, attachmentId) => emailAttachmentService.saveAs(attachmentId)));
  // Templates (Phase 2)
  ipcMain.handle('email:listTemplates', safe(() => ({ templates: emailTemplateService.list(), placeholders: emailTemplateService.placeholders(), categories: emailTemplateService.CATEGORIES, rules: emailTemplateService.RULES })));
  ipcMain.handle('email:saveTemplate', safe((_e, payload) => emailTemplateService.save(payload || {}, emailUserId())));
  ipcMain.handle('email:duplicateTemplate', safe((_e, id) => emailTemplateService.duplicate(id, emailUserId())));
  ipcMain.handle('email:deleteTemplate', safe((_e, id) => emailTemplateService.remove(id, emailUserId())));
  ipcMain.handle('email:setTemplateEnabled', safe((_e, id, enabled) => emailTemplateService.setEnabled(id, !!enabled, emailUserId())));
  ipcMain.handle('email:setTemplateDefault', safe((_e, id) => emailTemplateService.setDefault(id, emailUserId())));
  ipcMain.handle('email:assignTemplate', safe((_e, id, rule) => emailTemplateService.assignToRule(id, rule, emailUserId())));
  ipcMain.handle('email:previewTemplate', safe((_e, id, ids) => emailTemplateService.render(id, ids || {})));
  // Gemini AI + automation control (Phase 3). The API key never leaves the main process.
  // Approval centre, automation engine status, intervals, customer preferences (Phase 4)
  ipcMain.handle('email:listPending', safe((_e, params) => emailApprovalService.list(params || {})));
  ipcMain.handle('email:pendingCount', safe(() => emailApprovalService.count()));
  ipcMain.handle('email:getPending', safe((_e, id) => emailApprovalService.get(id)));
  ipcMain.handle('email:updatePending', safe((_e, id, p) => emailApprovalService.update(id, p || {})));
  ipcMain.handle('email:rejectPending', safe((_e, id, reason) => emailApprovalService.reject(id, reason, emailUserId())));
  ipcMain.handle('email:regeneratePending', safe((_e, id) => emailApprovalService.regenerate(id, emailUserId())));
  ipcMain.handle('email:approvePending', safe((_e, id) => emailApprovalService.approveAndSend(id, emailUserId())));
  ipcMain.handle('email:approveSelected', safe((_e, ids) => emailApprovalService.approveSelected(ids, emailUserId())));
  ipcMain.handle('email:getAutomationStatus', safe(() => ({ scheduler: emailScheduler.getStatus(), attention: emailAutomationService.attention(), intervals: emailAutomationService.getIntervals(), maxRetries: emailAutomationService.maxRetries() })));
  ipcMain.handle('email:saveIntervals', safe((_e, p) => emailAutomationService.saveIntervals(p || {}, emailUserId())));
  ipcMain.handle('email:saveMaxRetries', safe((_e, n) => emailAutomationService.saveMaxRetries(n, emailUserId())));
  ipcMain.handle('email:runAutomationNow', safe(() => emailScheduler.runOnce()));
  ipcMain.handle('email:getPreference', safe((_e, customerId) => emailPreferenceService.get(customerId)));
  ipcMain.handle('email:setPreference', safe((_e, customerId, doNotEmail) => emailPreferenceService.set(customerId, !!doNotEmail, emailUserId())));
  // Reports & logs, PDF attachments (Phase 5)
  ipcMain.handle('email:reportSummary', safe((_e, f) => emailReportService.summary(f || {})));
  ipcMain.handle('email:reportLogs', safe((_e, f) => emailReportService.logs(f || {})));
  ipcMain.handle('email:reportCategories', safe(() => emailReportService.categories()));
  ipcMain.handle('email:exportLogsCsv', safe((_e, f) => emailReportService.exportCsv(f || {})));
  ipcMain.handle('email:attachDocumentPdf', safe(async (_e, messageId, kind, id) => emailPdfService.attachToDraft(messageId, kind, id)));
  // Google sign-in + optional Inbox
  ipcMain.handle('email:startGoogleSignIn', safe(() => emailOAuthService.signIn()));
  ipcMain.handle('email:diagnoseConnection', safe((_e,id) => emailDiagnosticsService.diagnose(id)));
  ipcMain.handle('email:checkLibraries', safe(() => emailDiagnosticsService.libraryStatus()));
  ipcMain.handle('email:applySuggestedPort', safe((_e, alt) => emailSettingsService.applySuggestedPort(alt, emailUserId())));
  ipcMain.handle('email:getInbox', safe((_e,id) => emailInboxService.connectionInfo(id)));
  ipcMain.handle('email:saveInboxSettings', safe((_e, p) => emailInboxService.setConfig(p || {}, emailUserId())));
  ipcMain.handle('email:syncInbox', safe((_e,accountId) => emailInboxService.sync({accountId})));
  ipcMain.handle('email:listInbox', safe((_e, params) => emailInboxService.list(params || {})));
  ipcMain.handle('email:getInboxMessage', safe((_e, id, opts) => emailInboxService.get(id, opts || {})));
  ipcMain.handle('email:inboxSetRead', safe((_e, id, read) => emailInboxService.setRead(id, !!read)));
  ipcMain.handle('email:inboxSetStarred', safe((_e, id, on) => emailInboxService.setStarred(id, !!on)));
  ipcMain.handle('email:inboxArchive', safe((_e, id) => emailInboxService.archive(id)));
  ipcMain.handle('email:inboxDelete', safe((_e, id) => emailInboxService.remove(id)));
  ipcMain.handle('email:inboxSaveAttachment', safe((_e, attId) => emailInboxService.saveAttachment(attId)));
  ipcMain.handle('email:inboxPrepareReply', safe((_e, id) => emailInboxService.prepareReply(id)));
  ipcMain.handle('email:inboxPrepareForward', safe((_e, id) => emailInboxService.prepareForward(id, emailUserId())));
  ipcMain.handle('travel:duplicate', safe((_e, number) => require('../services/passportRules').alreadyRegistered(number)));
  ipcMain.handle('accounting:dailyAI', safe((_e, options) => require('../services/dailyAI').report(options)));
  ipcMain.handle('travel:extract', safe((_e, input) => require('../services/travelAi').extract(input)));
  ipcMain.handle('email:getAiSettings', safe(() => emailAiService.getAiSettings()));
  ipcMain.handle('email:saveAiSettings', safe((_e, payload) => emailAiService.saveAiSettings(payload || {}, emailUserId())));
  ipcMain.handle('email:getAiOptions', safe(() => { const a = emailAiService.getAiSettings(); return { enabled: a.enabled && a.hasKey, language: a.language, tone: a.tone, languages: a.languages, tones: a.tones, kinds: emailAiService.KINDS }; }));
  ipcMain.handle('email:listAiModels', safe((_e,options) => emailAiService.listModels(options || {})));
  ipcMain.handle('email:testAi', safe((_e,options) => emailAiService.testConnection(options || {})));
  ipcMain.handle('email:aiGenerate', safe((_e, params) => emailAiService.generate(params || {})));
  ipcMain.handle('email:aiTransform', safe((_e, op, params) => emailAiService.transform(op, params || {})));
  ipcMain.handle('email:getAutomation', safe(() => emailAutomationControlService.getState()));
  ipcMain.handle('email:automationHistory', safe(() => emailAutomationControlService.history()));
  ipcMain.handle('email:setAutomationMaster', safe((_e, on) => emailAutomationControlService.setMaster(!!on, emailUser())));
  ipcMain.handle('email:setAutomationPaused', safe((_e, on) => emailAutomationControlService.setPaused(!!on, emailUser())));
  ipcMain.handle('email:setAutomationCategory', safe((_e, key, on) => emailAutomationControlService.setCategory(key, !!on, emailUser())));
  ipcMain.handle('email:setAutomationRule', safe((_e, key, on) => emailAutomationControlService.setRule(key, !!on, emailUser())));
  ipcMain.handle('email:setAutomationRuleApproval', safe((_e, key, on) => emailAutomationControlService.setRuleAlwaysApproval(key, !!on, emailUser())));
  ipcMain.handle('email:setAutomationMode', safe((_e, mode, opts) => emailAutomationControlService.setMode(mode, opts || {}, emailUser())));
  ipcMain.handle('email:listLogs', safe((_e, messageId) => emailRepository.listLogs(messageId)));

  // ---- Saved Filters (Phase 19) -------------------------------------------------
  const savedFilterService = require('../services/savedFilterService');
  ipcMain.handle('savedFilters:list', safe((_e, module) => savedFilterService.list(module)));
  ipcMain.handle('savedFilters:create', safe((_e, payload) => savedFilterService.create(payload)));
  ipcMain.handle('savedFilters:delete', safe((_e, id) => savedFilterService.remove(id)));

  // ---- Customer 360 (ERP upgrade, Phase 2) ------------------------------
  ipcMain.handle('customer360:dossier', safe((_event, id, opts) => customer360Service.getDossier(id, opts ?? {})));
  ipcMain.handle('customer360:bookings', safe((_event, id, opts) => customer360Service.bookingHistory(id, opts ?? {})));
  ipcMain.handle('customer360:timeline', safe((_event, id, opts) => customer360Service.timeline(id, opts ?? {})));

  // ---- Supplier 360 + Package 360 (ERP upgrade, Phase 3) ----------------
  ipcMain.handle('supplier360:dossier', safe((_e, id) => supplier360Service.getDossier(id)));
  ipcMain.handle('supplier360:services', safe((_e, id, opts) => supplier360Service.serviceUsage(id, opts ?? {})));
  ipcMain.handle('supplier360:bookings', safe((_e, id) => supplier360Service.bookings(id)));
  ipcMain.handle('supplier360:invoices', safe((_e, id) => supplier360Service.invoices(id)));
  ipcMain.handle('supplier360:payments', safe((_e, id) => supplier360Service.payments(id)));
  ipcMain.handle('supplier360:timeline', safe((_e, id, opts) => supplier360Service.timeline(id, opts ?? {})));
  ipcMain.handle('package360:dossier', safe((_e, id) => package360Service.getDossier(id)));

  // ---- Booking 360 + Vouchers (ERP upgrade, Phase 4) ---------------------
  ipcMain.handle('bookingDossier:get', safe((_e, id) => bookingDossierService.getDossier(id)));
  ipcMain.handle('flights:itinerary:preview', safe((_e, flightId) => flightItineraryService.buildItineraryHtml(flightId).html));
  ipcMain.handle('flights:itinerary:print', safe(async (_e, flightId) => pdfService.printHtml(flightItineraryService.buildItineraryHtml(flightId).html)));
  ipcMain.handle('flights:itinerary:pdf', safe(async (_e, flightId) => {
    const { html, suggestedName } = flightItineraryService.buildItineraryHtml(flightId);
    return pdfService.savePdf(html, suggestedName, 'Save Flight Itinerary');
  }));
  const extraVouchers = require('../services/extraVoucherService');
  ipcMain.handle('vouchers:visa:preview', safe((_e, id) => extraVouchers.buildVisaVoucherHtml(id).html));
  ipcMain.handle('vouchers:visa:print', safe(async (_e, id) => pdfService.printHtml(extraVouchers.buildVisaVoucherHtml(id).html)));
  ipcMain.handle('vouchers:visa:pdf', safe(async (_e, id) => { const { html, suggestedName } = extraVouchers.buildVisaVoucherHtml(id); return pdfService.savePdf(html, suggestedName, 'Save Voucher'); }));
  ipcMain.handle('vouchers:flight:preview', safe((_e, id) => extraVouchers.buildFlightVoucherHtml(id).html));
  ipcMain.handle('vouchers:flight:print', safe(async (_e, id) => pdfService.printHtml(extraVouchers.buildFlightVoucherHtml(id).html)));
  ipcMain.handle('vouchers:flight:pdf', safe(async (_e, id) => { const { html, suggestedName } = extraVouchers.buildFlightVoucherHtml(id); return pdfService.savePdf(html, suggestedName, 'Save Voucher'); }));
  ipcMain.handle('vouchers:service:preview', safe((_e, id) => extraVouchers.buildServiceVoucherHtml(id).html));
  ipcMain.handle('vouchers:service:print', safe(async (_e, id) => pdfService.printHtml(extraVouchers.buildServiceVoucherHtml(id).html)));
  ipcMain.handle('vouchers:service:pdf', safe(async (_e, id) => { const { html, suggestedName } = extraVouchers.buildServiceVoucherHtml(id); return pdfService.savePdf(html, suggestedName, 'Save Voucher'); }));
  ipcMain.handle('vouchers:available', safe((_e, bookingId) => voucherService.availableVouchers(bookingId)));
  ipcMain.handle('vouchers:hotel:preview', safe((_e, bookingId, hotelId) => voucherService.buildHotelVoucherHtml(bookingId, hotelId).html));
  ipcMain.handle('vouchers:hotel:print', safe(async (_e, bookingId, hotelId) => {
    const { html } = voucherService.buildHotelVoucherHtml(bookingId, hotelId);
    return pdfService.printHtml(html);
  }));
  ipcMain.handle('vouchers:hotel:pdf', safe(async (_e, bookingId, hotelId) => {
    const { html, suggestedName } = voucherService.buildHotelVoucherHtml(bookingId, hotelId);
    return pdfService.savePdf(html, suggestedName, 'Save Hotel Voucher');
  }));
  ipcMain.handle('vouchers:transport:preview', safe((_e, bookingId, transportId) => voucherService.buildTransportVoucherHtml(bookingId, transportId).html));
  ipcMain.handle('vouchers:transport:print', safe(async (_e, bookingId, transportId) => {
    const { html } = voucherService.buildTransportVoucherHtml(bookingId, transportId);
    return pdfService.printHtml(html);
  }));
  ipcMain.handle('vouchers:transport:pdf', safe(async (_e, bookingId, transportId) => {
    const { html, suggestedName } = voucherService.buildTransportVoucherHtml(bookingId, transportId);
    return pdfService.savePdf(html, suggestedName, 'Save Transport Voucher');
  }));

  // ---- Voucher Management page: the ten voucher types in one place (read-only; prints in the premium voucher design) ----
  const voucherCenter = require('../services/voucherCenterService');
  ipcMain.handle('voucherCenter:types', safe(() => voucherCenter.types()));
  // A type the signed-in person may not view comes back as null, so its number is not leaked to the screen.
  ipcMain.handle('voucherCenter:counts', safe(() => {
    const all = voucherCenter.counts();
    const user = (() => { try { return sessionService.current(); } catch (_) { return null; } })();
    const out = {};
    for (const [type, n] of Object.entries(all)) out[type] = user && user.permissions && user.permissions[voucherCenter.TYPE_MODULE[type]] && user.permissions[voucherCenter.TYPE_MODULE[type]].view ? n : null;
    return out;
  }));
  ipcMain.handle('voucherCenter:list', safe((_e, opts) => voucherCenter.list(opts || {})));
  ipcMain.handle('voucherCenter:preview', safe((_e, type, id, lang) => voucherCenter.build(type, id, lang).html));
  ipcMain.handle('voucherCenter:print', safe(async (_e, type, id, lang) => pdfService.printHtml(voucherCenter.build(type, id, lang).html)));
  ipcMain.handle('voucherCenter:pdf', safe(async (_e, type, id, lang) => {
    const { html, suggestedName } = voucherCenter.build(type, id, lang);
    return pdfService.savePdf(html, suggestedName, 'Save Voucher');
  }));

  // ---- Custom Report Builder (ERP upgrade, Phase 6) ----------------------
  ipcMain.handle('customReports:meta', safe(() => ({
    types: customReportService.listReportTypes(),
    serviceTypes: customReportService.listServiceTypes(),
    opsTypes: customReportService.listTravelOpsTypes()
  })));
  ipcMain.handle('customReports:dateFields', safe((_e, reportType) => customReportService.listDateFields(reportType)));
  ipcMain.handle('customReports:sections', safe((_e, reportType) => customReportService.listSections(reportType)));
  ipcMain.handle('customReports:run', safe((_e, spec) => customReportService.runAsync(spec)));   // chunked: a huge report no longer freezes the app
  ipcMain.handle('customReports:exportPdf', safe(async (_e, reportData) => exportService.exportMultiSectionPdf(reportData)));
  ipcMain.handle('customReports:print', safe(async (_e, reportData) => exportService.printMultiSectionReport(reportData)));
  ipcMain.handle('customReports:exportCsv', safe(async (_e, reportData) => exportService.exportCsv(reportData)));

  // Shared report export endpoints (ERP upgrade, Phase 7): generic so the
  // Custom Report Builder, Ledger/Supplier Ledger, and the Customer/Supplier/
  // Booking/Package 360 dossiers can all save a real multi-sheet .xlsx, a
  // one-document multi-section PDF, or print, without each page needing its
  // own export plumbing.
  ipcMain.handle('reportExport:exportExcel', safe(async (_e, sheets, suggestedName) => excelExportService.saveWorkbook(sheets, suggestedName)));
  ipcMain.handle('reportExport:exportPdf', safe(async (_e, reportData) => exportService.exportMultiSectionPdf(reportData)));
  ipcMain.handle('reportExport:print', safe(async (_e, reportData) => exportService.printMultiSectionReport(reportData)));

  ipcMain.handle('reportHistory:record', safe((_e, payload) => reportHistoryService.record({ ...payload, userId: (sessionService.current() || {}).id || null })));
  ipcMain.handle('reportHistory:list', safe((_e, params) => reportHistoryService.list(params)));
  ipcMain.handle('reportHistory:get', safe((_e, id) => reportHistoryService.get(id)));
  ipcMain.handle('reportHistory:regenerate', safe((_e, id) => reportHistoryService.regenerate(id)));
  ipcMain.handle('reportHistory:remove', safe((_e, id) => reportHistoryService.remove(id)));


  // ---- Customers (Phase 4) ---------------------------------------------
  ipcMain.handle('airlines:list', safe(() => airlineService.list()));
  ipcMain.handle('airlines:save', safe((_e, payload) => airlineService.save(payload)));
  ipcMain.handle('airlines:remove', safe((_e, id) => airlineService.remove(id)));
  ipcMain.handle('cancellations:preview', safe((_e, id, opts) => cancellationService.preview(id, opts || {})));
  ipcMain.handle('cancellations:register', safe((_e, filters) => require('../services/cancellationReportService').register(filters || {})));
  ipcMain.handle('cancellations:dashboard', safe((_e, range) => require('../services/cancellationReportService').dashboard(range || {})));
  ipcMain.handle('cancellations:summary', safe((_e, filters) => require('../services/cancellationReportService').summary(filters || {})));
  ipcMain.handle('supplierSettlements:list', safe((_e, filters) => supplierSettlementService.list(filters || {})));
  ipcMain.handle('supplierSettlements:get', safe((_e, id) => supplierSettlementService.get(id)));
  ipcMain.handle('supplierSettlements:record', safe((_e, id, payload) => {
    const session = sessionService.current();
    return supplierSettlementService.recordReceipt(id, payload || {}, session && session.id);
  }));
  ipcMain.handle('supplierSettlements:void', safe((_e, receiptId, payload) => {
    const session = sessionService.current();
    return supplierSettlementService.voidReceipt(receiptId, { reason: payload && payload.reason, userId: session && session.id });
  }));
  ipcMain.handle('supplierSettlements:setStatus', safe((_e, id, payload) => {
    const session = sessionService.current();
    return supplierSettlementService.setStatus(id, { ...(payload || {}), userId: session && session.id });
  }));
  ipcMain.handle('cancellations:statement', safe((_e, id, lang) => require('../services/cancellationDocuments').buildStatementHtml(id, lang).html));
  ipcMain.handle('cancellations:statementPrint', safe(async (_e, id, lang) => pdfService.printHtml(require('../services/cancellationDocuments').buildStatementHtml(id, lang).html)));
  ipcMain.handle('cancellations:statementPdf', safe(async (_e, id, lang) => { const { html, suggestedName } = require('../services/cancellationDocuments').buildStatementHtml(id, lang); return pdfService.savePdf(html, suggestedName, 'Save Cancellation Statement'); }));
  ipcMain.handle('cancellations:reverse', safe((_e, id, payload) => {
    const session = sessionService.current();
    if (!session || !session.isOwner) throw new Error('Only an Admin can reverse a cancellation.');
    return cancellationService.reverse(id, { reason: payload && payload.reason, userId: session.id });
  }));
  ipcMain.handle('cancellations:history', safe((_e, id) => cancellationService.history(id)));
  ipcMain.handle('cancellations:cancel', safe((_e, id, payload) => {
    const session = sessionService.current();
    const approvals = require('../services/approvalService');
    // A refund that comes out of a cancellation goes through the same approval rule as a refund typed on the Refunds screen.
    const refundGate = (rp) => approvals.gate('refund_create', { amount: rp.refund_amount, summary: `Refund of ${rp.refund_amount} to customer #${rp.customer_id} (booking cancellation)`, payload: rp }, session);
    // A cancellation above the approvals threshold - or any with a waived fee - waits for an approver (when approvals are switched on).
    const waivers = cancellationService.assessWaivers(id, payload || {}, !!session.permissions.refunds?.create);
    const paid = cancellationService.preview(id, {}).paid_amount;
    const held = approvals.gate('booking_cancel', {
      amount: waivers.length ? 1e12 : paid,
      summary: `Cancel booking #${id}${waivers.length ? ` with ${waivers.map((w) => `${w.fee_kind.toLowerCase()} fee ${w.original_fee} -> ${w.final_fee}`).join(', ')} (waiver)` : ''}: ${String((payload || {}).reason || '').slice(0, 80)}`,
      payload: { booking_id: Number(id), payload: payload || {}, requested_by: session && session.id }
    }, session);
    if (held) return held;
    return cancellationService.cancel(id, payload || {}, { userId: session && session.id, refundGate });
  }));
  ipcMain.handle('cancellationPolicy:get', safe((_e, supplierId) => cancellationService.getPolicy(supplierId || null)));
  ipcMain.handle('cancellationPolicy:save', safe((_e, supplierId, tiers) => cancellationService.savePolicy(supplierId || null, tiers)));
  ipcMain.handle('passportAlerts:list', safe((_e, params) => passportAlertService.list(params || {})));
  ipcMain.handle('passportAlerts:summary', safe(() => passportAlertService.summary()));
  ipcMain.handle('passportAlerts:parseMrz', safe((_e, text) => mrz.parseMrz(text)));
  ipcMain.handle('passportAlerts:pickScan', safe(() => passportAlertService.pickScan()));
  ipcMain.handle('passportAlerts:viewScan', safe((_e, p) => passportAlertService.viewScan(p)));
  ipcMain.handle('customers:cnicDuplicates', safe(() => cnicRules.findExistingDuplicates()));
  ipcMain.handle('customers:list', safe((_event, params) => customerService.list(params)));
  ipcMain.handle('customers:get', safe((_event, id) => customerService.get(id)));
  ipcMain.handle('customers:create', safe((_event, payload) => customerService.create(payload)));
  ipcMain.handle('customers:update', safe((_event, id, payload) => customerService.update(id, payload)));
  ipcMain.handle('customers:delete', safe((_event, id) => customerService.remove(id)));

  // Phase 5+: umrah/hajj/tours, bookings, etc.

  // ---- Umrah (Phase 5) --------------------------------------------------
  ipcMain.handle('umrah:packages:list', safe(() => umrahService.packages.list()));
  ipcMain.handle('umrah:packages:get', safe((_e, id) => umrahService.packages.get(id)));
  ipcMain.handle('umrah:packages:create', safe((_e, payload) => umrahService.packages.create(payload)));
  ipcMain.handle('umrah:packages:update', safe((_e, id, payload) => umrahService.packages.update(id, payload)));
  ipcMain.handle('umrah:packages:delete', safe((_e, id) => umrahService.packages.remove(id)));

  ipcMain.handle('umrah:groups:list', safe(() => umrahService.groups.list()));
  ipcMain.handle('umrah:groups:get', safe((_e, id) => umrahService.groups.get(id)));
  ipcMain.handle('umrah:groups:create', safe((_e, payload) => umrahService.groups.create(payload)));
  ipcMain.handle('umrah:groups:update', safe((_e, id, payload) => umrahService.groups.update(id, payload)));
  ipcMain.handle('umrah:groups:delete', safe((_e, id) => umrahService.groups.remove(id)));
  ipcMain.handle('umrah:groups:passengers:list', safe((_e, groupId) => umrahService.passengers.list(groupId)));
  ipcMain.handle('umrah:groups:passengers:add', safe((_e, groupId, customerId, notes) => umrahService.passengers.add(groupId, customerId, notes)));
  ipcMain.handle('umrah:groups:passengers:remove', safe((_e, membershipId, groupId) => umrahService.passengers.remove(membershipId, groupId)));

  // ---- Hajj (Phase 5) ----------------------------------------------------
  ipcMain.handle('hajj:packages:list', safe(() => hajjService.packages.list()));
  ipcMain.handle('hajj:packages:get', safe((_e, id) => hajjService.packages.get(id)));
  ipcMain.handle('hajj:packages:create', safe((_e, payload) => hajjService.packages.create(payload)));
  ipcMain.handle('hajj:packages:update', safe((_e, id, payload) => hajjService.packages.update(id, payload)));
  ipcMain.handle('hajj:packages:delete', safe((_e, id) => hajjService.packages.remove(id)));

  ipcMain.handle('hajj:groups:list', safe(() => hajjService.groups.list()));
  ipcMain.handle('hajj:groups:get', safe((_e, id) => hajjService.groups.get(id)));
  ipcMain.handle('hajj:groups:create', safe((_e, payload) => hajjService.groups.create(payload)));
  ipcMain.handle('hajj:groups:update', safe((_e, id, payload) => hajjService.groups.update(id, payload)));
  ipcMain.handle('hajj:groups:delete', safe((_e, id) => hajjService.groups.remove(id)));
  ipcMain.handle('hajj:groups:pilgrims:list', safe((_e, groupId) => hajjService.pilgrims.list(groupId)));
  ipcMain.handle('hajj:groups:pilgrims:add', safe((_e, groupId, customerId, notes) => hajjService.pilgrims.add(groupId, customerId, notes)));
  ipcMain.handle('hajj:groups:pilgrims:remove', safe((_e, membershipId, groupId) => hajjService.pilgrims.remove(membershipId, groupId)));

  // ---- Tours (Phase 5) ----------------------------------------------------
  ipcMain.handle('tours:list', safe(() => tourService.list()));
  ipcMain.handle('tours:get', safe((_e, id) => tourService.get(id)));
  ipcMain.handle('tours:create', safe((_e, payload) => tourService.create(payload)));
  ipcMain.handle('tours:update', safe((_e, id, payload) => tourService.update(id, payload)));
  ipcMain.handle('tours:delete', safe((_e, id) => tourService.remove(id)));
  ipcMain.handle('tours:passengers:list', safe((_e, tourId) => tourService.passengers.list(tourId)));
  ipcMain.handle('tours:passengers:add', safe((_e, tourId, customerId, notes) => tourService.passengers.add(tourId, customerId, notes)));
  ipcMain.handle('tours:passengers:remove', safe((_e, membershipId, tourId) => tourService.passengers.remove(membershipId, tourId)));

  // ---- Bookings (Phase 6) -------------------------------------------------
  ipcMain.handle('bookings:list', safe((_e, params) => bookingService.list(params)));
  ipcMain.handle('bookings:get', safe((_e, id) => bookingService.get(id)));
  ipcMain.handle('bookings:listByCustomer', safe((_e, customerId) => bookingService.listByCustomer(customerId)));
  ipcMain.handle('bookings:create', safe((_e, payload) => {if(payload?.status==='Cancelled')throw Error('Create an active booking first.');return bookingService.create(payload);}));
  ipcMain.handle('bookings:update', safe((_e, id, payload) => {
    // A cancelled booking cannot be brought back by editing its status: it goes through "Reverse cancellation" (Admin, with a reason).
    const cur = require('../../src/database/db').getDb().prepare('SELECT status FROM bookings WHERE id = ?').get(Number(id));
    if(cur && cur.status!=='Cancelled' && payload?.status==='Cancelled')throw Error('Use Cancel booking to settle invoices, fees and refunds.');
    if (cur && cur.status === 'Cancelled' && payload?.status !== 'Cancelled') {
      throw new Error('This booking is cancelled. To bring it back use the cancellation button of this booking > "Reverse cancellation" (Admin only, with a reason).');
    }
    const { restore_reason, restored_by, ...clean } = payload || {};
    return bookingService.update(id, clean);
  }));
  ipcMain.handle('bookings:delete', safe((_e, id) => bookingService.remove(id)));
  ipcMain.handle('bookings:referenceOptions', safe((_e, type) => bookingService.getReferenceOptions(type)));
  ipcMain.handle('bookings:packageOptions', safe((_e, packageType) => bookingService.packageOptions(packageType)));
  ipcMain.handle('bookings:readiness', safe((_e, id) => readinessService.check(id)));
  ipcMain.handle('bookings:readinessMembers', safe((_e, id) => readinessService.memberSummary(id)));
  ipcMain.handle('bookings:markReady', safe((_e, id, opts) => readinessService.markReady(id, opts)));
  ipcMain.handle('bookings:clearReady', safe((_e, id) => readinessService.clearReady(id)));
  ipcMain.handle('bookings:groupOptions', safe((_e, type) => bookingService.groupOptions(type)));
  ipcMain.handle('bookings:passengers:list', safe((_e, bookingId) => bookingService.passengers.list(bookingId)));
  ipcMain.handle('bookings:passengers:add', safe((_e, bookingId, customerId, notes) => bookingService.passengers.add(bookingId, customerId, notes)));
  ipcMain.handle('bookings:passengers:remove', safe((_e, membershipId, bookingId) => bookingService.passengers.remove(membershipId, bookingId)));
  ipcMain.handle('bookings:options', safe((_e, params) => bookingService.listOptions(params || {})));

  // ---- Flights (Phase 7) --------------------------------------------------
  ipcMain.handle('flights:list', safe((_e, params) => flightService.list(params)));
  ipcMain.handle('flights:get', safe((_e, id) => flightService.get(id)));
  ipcMain.handle('flights:create', safe((_e, payload) => flightService.create(serviceInput(payload,'flight'))));
  ipcMain.handle('flights:update', safe((_e, id, payload) => flightService.update(id, serviceInput(payload,'flight'))));
  ipcMain.handle('flights:delete', safe((_e, id) => flightService.remove(id)));
  ipcMain.handle('flights:passengers:list', safe((_e, flightId) => flightService.passengers.list(flightId)));
  ipcMain.handle('flights:passengers:add', safe((_e, flightId, customerId) => flightService.passengers.add(flightId, customerId)));
  ipcMain.handle('flights:passengers:remove', safe((_e, membershipId) => flightService.passengers.remove(membershipId)));
  ipcMain.handle('flights:travellers:list', safe((_e, flightId) => flightService.travellers.list(flightId)));
  ipcMain.handle('flights:travellers:add', safe((_e, flightId, travellerId, options) => flightService.travellers.add(flightId, travellerId, options || {})));
  ipcMain.handle('flights:travellers:addAll', safe((_e, flightId, options) => flightService.travellers.addAll(flightId, options || {})));
  ipcMain.handle('flights:travellers:remove', safe((_e, membershipId, options) => flightService.travellers.remove(membershipId, options || {})));
  ipcMain.handle('flights:members:list', safe((_e, flightId) => flightService.members.list(flightId)));
  ipcMain.handle('flights:members:save', safe((_e, flightId, members) => flightService.members.save(flightId, members)));
  ipcMain.handle('flights:listTrips', safe((_e, params) => flightService.listTrips(params)));
  ipcMain.handle('flights:stats', safe(() => flightService.stats()));
  ipcMain.handle('flights:getDetail', safe((_e, id) => flightService.getDetail(id)));
  ipcMain.handle('flights:trips:create', safe((_e, payload) => flightService.createTrip(payload)));
  ipcMain.handle('flights:trips:update', safe((_e, payload) => flightService.updateTrip(payload)));
  ipcMain.handle('flights:trips:delete', safe((_e, tripGroupId) => flightService.removeTrip(tripGroupId)));
  ipcMain.handle('flights:options', safe(() => ({ statuses: flightService.STATUSES, tripTypes: flightService.TRIP_TYPES, classes: flightService.CLASSES, stops: flightService.STOPS, passengerTypes: flightService.PASSENGER_TYPES })));
  ipcMain.handle('flights:listByBooking', safe((_e, bookingId) => flightService.listByBooking(bookingId)));

  // ---- Hotels (Phase 7) ----------------------------------------------------
  ipcMain.handle('hotels:list', safe((_e, params) => hotelService.list(params)));
  ipcMain.handle('hotels:get', safe((_e, id) => hotelService.get(id)));
  ipcMain.handle('hotels:create', safe((_e, payload) => hotelService.create(serviceInput(payload,'hotel'))));
  ipcMain.handle('hotels:update', safe((_e, id, payload) => hotelService.update(id, serviceInput(payload,'hotel'))));
  ipcMain.handle('hotels:delete', safe((_e, id) => hotelService.remove(id)));
  ipcMain.handle('hotels:guests:list', safe((_e, hotelId) => hotelService.guests.list(hotelId)));
  ipcMain.handle('hotels:guests:update', safe((_e, hotelId, guests) => hotelService.guests.save(hotelId, guests)));
  ipcMain.handle('hotels:listByBooking', safe((_e, bookingId) => hotelService.listByBooking(bookingId)));
  ipcMain.handle('hotels:statuses', safe(() => hotelService.STATUSES));

  // ---- Visa (Phase 7) -------------------------------------------------------
  ipcMain.handle('visa:list', safe((_e, params) => visaService.list(params)));
  ipcMain.handle('visa:get', safe((_e, id) => visaService.get(id)));
  ipcMain.handle('visa:create', safe((_e, payload) => visaService.create(serviceInput(payload,'visa'))));
  ipcMain.handle('visa:update', safe((_e, id, payload) => visaService.update(id, serviceInput(payload,'visa'))));
  ipcMain.handle('visa:delete', safe((_e, id) => visaService.remove(id)));
  const agentPrices = require('../services/agentPriceService');
  ipcMain.handle('agents:priceList', safe((_e, agentId) => agentPrices.list(agentId)));
  ipcMain.handle('agents:priceSave', safe((_e, agentId, p) => agentPrices.save(agentId, p || {})));
  ipcMain.handle('agents:priceRemove', safe((_e, id) => agentPrices.remove(id)));
  ipcMain.handle('agents:priceFor', safe((_e, agentId, packageId) => agentPrices.resolve(agentId, packageId)));
  const agentRules = require('../services/agentCommissionRuleService');
  ipcMain.handle('agents:rulesList', safe((_e, agentId) => agentRules.list(agentId)));
  ipcMain.handle('agents:ruleSave', safe((_e, agentId, p) => agentRules.save(agentId, p || {})));
  ipcMain.handle('agents:ruleRemove', safe((_e, id) => agentRules.remove(id)));
  const visaFeeService = require('../services/visaFeeService');
  function checkTravelPosting(p){
    const user=sessionService.current();
    const allowed=m=>user.permissions[m]?.view && user.permissions[m]?.create;
    if(p.invoice_id&&!allowed('invoices'))throw Error('Invoice view and create permissions required.');
    if(p.supplier_invoice_id&&(!allowed('supplier_invoices')||!user.capabilities?.view_supplier_costs))throw Error('Supplier bill and cost permissions required.');
  }
  ipcMain.handle('visa:reject', safe((_e, id, p={}) => {
    checkTravelPosting(p);
    return visaFeeService.reject(id,p,actingId());
  }));
  ipcMain.handle('visaFees:list', safe(() => visaFeeService.listFees()));
  ipcMain.handle('visaFees:save', safe((_e, p) => visaFeeService.saveFee(p || {})));
  ipcMain.handle('visaFees:remove', safe((_e, id) => visaFeeService.removeFee(id)));
  ipcMain.handle('visaFees:suggest', safe((_e, country, type) => visaFeeService.suggest(country, type)));
  ipcMain.handle('visa:expiringSoon', safe((_e, days) => visaService.getExpiringSoon(days)));
  ipcMain.handle('visa:createForBooking', safe((_e, bookingId, options) => visaService.createForBooking(bookingId, options)));
  ipcMain.handle('visa:listByBooking', safe((_e, bookingId) => visaService.listByBooking(bookingId)));

  // ---- Transportation (Phase 7) ---------------------------------------------
  ipcMain.handle('transportation:list', safe((_e, params) => transportationService.list(params)));
  ipcMain.handle('transportation:get', safe((_e, id) => transportationService.get(id)));
  ipcMain.handle('transportation:create', safe((_e, payload) => transportationService.create(payload)));
  ipcMain.handle('transportation:update', safe((_e, id, payload) => transportationService.update(id, payload)));
  ipcMain.handle('transportation:delete', safe((_e, id) => transportationService.remove(id)));
  ipcMain.handle('transportation:listByBooking', safe((_e, bookingId) => transportationService.listByBooking(bookingId)));
  ipcMain.handle('transportation:members:list', safe((_e, id) => transportationService.members.list(id)));
  ipcMain.handle('transportation:members:save', safe((_e, id, members) => transportationService.members.save(id, members)));
  ipcMain.handle('transportation:statuses', safe(() => transportationService.STATUSES));

  // ---- Invoice Templates (Phase 8) -----------------------------------------
  ipcMain.handle('invoiceTemplates:list', safe(() => invoiceTemplateService.list()));
  ipcMain.handle('invoiceTemplates:get', safe((_e, id) => invoiceTemplateService.get(id)));
  ipcMain.handle('invoiceTemplates:create', safe((_e, payload) => invoiceTemplateService.create(payload)));
  ipcMain.handle('invoiceTemplates:update', safe((_e, id, payload) => invoiceTemplateService.update(id, payload)));
  ipcMain.handle('invoiceTemplates:delete', safe((_e, id) => invoiceTemplateService.remove(id)));
  ipcMain.handle('invoiceTemplates:setDefault', safe((_e, id) => invoiceTemplateService.setDefault(id)));
  ipcMain.handle('invoiceTemplates:tokens', safe(() => invoiceTemplateService.AVAILABLE_TOKENS));

  // ---- Invoices (Phase 8) --------------------------------------------------
  ipcMain.handle('invoices:list', safe((_e, params) => invoiceService.list(params)));
  ipcMain.handle('invoices:get', safe((_e, id) => invoiceService.get(id)));
  ipcMain.handle('invoices:listByCustomer', safe((_e, customerId) => invoiceService.listByCustomer(customerId)));
  ipcMain.handle('invoices:listByBooking', safe((_e, bookingId) => invoiceService.listByBooking(bookingId)));
  ipcMain.handle('invoices:create', safe((_e, payload) => {
    const discount = Number(payload && payload.discount) || 0;
    const held = discount > 0 && require('../services/approvalService').gate('invoice_create', { amount: discount, summary: `New invoice with a discount of ${discount} (customer #${payload.customer_id})`, payload }, sessionService.current());
    return held || invoiceService.create(payload);
  }));
  ipcMain.handle('invoices:update', safe((_e, id, payload) => {
    const discount = Number(payload && payload.discount) || 0;
    const current = invoiceService.get(id);
    // only a discount that is being RAISED needs approval; saving other changes to an already-discounted invoice does not
    const held = discount > Number(current.discount || 0) && require('../services/approvalService').gate('invoice_update', { amount: discount, summary: `Raise the discount on invoice ${current.invoice_number} from ${Number(current.discount || 0)} to ${discount}`, payload: { id, payload } }, sessionService.current());
    return held || invoiceService.update(id, payload);
  }));
  ipcMain.handle('invoices:cancel', safe((_e, id) => invoiceService.cancel(id)));
  ipcMain.handle('invoices:delete', safe((_e, id, reason) => invoiceService.remove(id, { reason, userId: actingId() })));
  ipcMain.handle('invoices:duplicate', safe((_e, id) => invoiceService.duplicate(id)));
  ipcMain.handle('invoices:draftFromBooking', safe((_e, bookingId, opts) => invoiceDraftService.buildDraft(bookingId, opts || {})));
  ipcMain.handle('invoices:createFromBooking', safe((_e, bookingId) => invoiceService.createFromBooking(bookingId)));
  ipcMain.handle('invoices:generatePdf', safe(async (_e, id, opts) => {
    const html = invoiceService.buildInvoiceHtml(id, opts || {});
    const invoice = invoiceService.get(id);
    return pdfService.saveInvoicePdf(html, `${invoice.invoice_number}.pdf`);
  }));
  // In-app preview: the exact HTML the PDF/print is made from, shown in a pane before saving or printing.
  ipcMain.handle('invoices:preview', safe((_e, id, opts) => invoiceService.buildInvoiceHtml(id, opts || {})));
  ipcMain.handle('invoices:print', safe(async (_e, id, opts) => {
    const html = invoiceService.buildInvoiceHtml(id, opts || {});
    return pdfService.printHtml(html);
  }));

  // ---- Payments (Phase 9) ---------------------------------------------------
  ipcMain.handle('payments:list', safe((_e, params) => paymentService.list(params)));
  ipcMain.handle('payments:get', safe((_e, id) => paymentService.get(id)));
  ipcMain.handle('payments:create', safe((_e, payload) => {
    if (payload.payment_type !== 'Refund') return paymentService.create(payload);
    const user = sessionService.current();
    const denial = accessControl.authorize('refunds:create', [payload], user);
    if (denial) throw new Error(denial);
    const refund = { ...payload, refund_amount: payload.amount, refund_date: payload.payment_date || null,
      staff_id: user.id, reason: payload.notes || null };
    const held = approvalService.gate('refund_create', { amount: refund.refund_amount, thresholdAmount: refundService.approvalAmount(refund), summary: `Refund of ${refund.refund_amount} to customer #${refund.customer_id}`, payload: refund }, user);
    if (held) return held;
    const result = refundService.create(refund);
    return { id: result.paymentId, refund_id: result.id };
  }));
  ipcMain.handle('payments:createAllocated', safe((_e, payload) => paymentService.createAllocated(payload)));
  const approvalService = require('../services/approvalService');
  ipcMain.handle('payments:void', safe((_e, id, reason) => {
    const p = paymentService.get(id);
    const held = approvalService.gate('payment_void', { amount: p.amount, summary: `Void payment PAY-${String(id).padStart(5, '0')} of ${p.amount} (${p.customer_name || 'customer'})`, payload: { id, reason } }, sessionService.current());
    return held || paymentService.remove(id, { reason, userId: actingId() });
  }));
  ipcMain.handle('payments:listByBooking', safe((_e, bookingId) => paymentService.listByBooking(bookingId)));

  // ---- Customer Ledger (Phase 9) --------------------------------------------
  ipcMain.handle('ledger:list', safe((_e, customerId) => ledgerService.list(customerId)));
  ipcMain.handle('ledger:getBalance', safe((_e, customerId) => ledgerService.getBalance(customerId)));
  ipcMain.handle('ledger:filteredView', safe((_e, customerId, opts) => ledgerService.filteredView(customerId, opts)));
  ipcMain.handle('ledger:transactionTypes', safe((_e, customerId) => ledgerService.transactionTypes(customerId)));
  ipcMain.handle('ledger:exportPdf', reportLogged('std_ledger', '/ledger', 'PDF', (reportData) => exportService.exportPdf(reportData)));
  ipcMain.handle('ledger:exportCsv', reportLogged('std_ledger', '/ledger', 'CSV', (reportData) => exportService.exportCsv(reportData)));
  ipcMain.handle('ledger:print', reportLogged('std_ledger', '/ledger', 'Print', (reportData) => exportService.printReport(reportData)));

  ipcMain.handle('advances:available', safe((_e, customerId) => advanceService.availableAdvances(customerId)));
  ipcMain.handle('advances:listAll', safe((_e, params) => advanceService.listAll(params)));
  ipcMain.handle('advances:applicationsForInvoice', safe((_e, invoiceId) => advanceService.applicationsForInvoice(invoiceId)));
  ipcMain.handle('advances:applyToInvoice', safe((_e, payload) => advanceService.applyToInvoice(payload)));
  ipcMain.handle('advances:reverseApplication', safe((_e, applicationId) => advanceService.reverseApplication(applicationId)));
  ipcMain.handle('advances:summary', safe((_e, customerId) => advanceService.summary(customerId)));

  // ---- Expenses (Phase 10) --------------------------------------------------
  ipcMain.handle('expenses:categories:list', safe(() => expenseService.listCategories()));
  ipcMain.handle('expenses:categories:create', safe((_e, name) => expenseService.createCategory(name)));
  ipcMain.handle('expenses:categories:delete', safe((_e, id) => expenseService.removeCategory(id)));
  ipcMain.handle('expenses:list', safe((_e, params) => expenseService.list(params)));
  ipcMain.handle('expenses:get', safe((_e, id) => expenseService.get(id)));
  ipcMain.handle('expenses:create', safe((_e, payload) => expenseService.create(payload)));
  ipcMain.handle('expenses:update', safe((_e, id, payload) => expenseService.update(id, payload)));
  ipcMain.handle('expenses:delete', safe((_e, id, reason) => expenseService.remove(id, { reason, userId: actingId() })));

  // ---- Profit (Phase 10/21) --------------------------------------------------
  ipcMain.handle('profit:getSummary', safe(() => profitService.getSummary()));
  ipcMain.handle('profit:getMonthly', safe((_e, months) => profitService.getMonthly(months)));
  ipcMain.handle('profit:getByBookingType', safe(() => profitService.getByBookingType()));
  ipcMain.handle('profit:getByCustomer', safe((_e, customerId) => profitService.getByCustomer(customerId)));
  ipcMain.handle('profit:getByBooking', safe((_e, bookingId) => profitService.getByBooking(bookingId)));

  // ---- Documents (Phase 11) --------------------------------------------------
  ipcMain.handle('documents:list', safe((_e, params) => documentService.list(params)));
  ipcMain.handle('documents:get', safe((_e, id) => documentService.get(id)));
  ipcMain.handle('documents:byBooking', safe((_e, bookingId) => documentService.byBooking(bookingId)));
  ipcMain.handle('documents:upload', safe((_e, payload) => documentService.upload(payload)));
  ipcMain.handle('documents:open', safe((_e, id) => documentService.openFile(id)));
  ipcMain.handle('documents:downloadAs', safe((_e, id) => documentService.downloadAs(id)));
  ipcMain.handle('documents:rename', safe((_e, id, newName) => documentService.rename(id, newName)));
  ipcMain.handle('documents:delete', safe((_e, id) => documentService.remove(id)));
  ipcMain.handle('documents:types', safe(() => documentService.DOCUMENT_TYPES));

  // ---- Reports (Phase 12) ---------------------------------------------------
  ipcMain.handle('reports:listTypes', safe(() => reportService.listReportTypes()));
  ipcMain.handle('reports:run', safe(async (_e, key, filters) => {
    const result = reportService.run(key, filters);
    const label = (reportService.listReportTypes().find((t) => t.key === key) || {}).label || 'Report';
    try { reportHistoryService.recordExport({ title: label }, { source: 'std_report', page: '/reports', format: 'Preview', userId: (sessionService.current() || {}).id || null }); } catch (_) { /* never blocks the report */ }
    return result;
  }));
  ipcMain.handle('reports:exportCsv', reportLogged('std_report', '/reports', 'CSV', (reportData) => exportService.exportCsv(reportData)));
  ipcMain.handle('reports:exportPdf', reportLogged('std_report', '/reports', 'PDF', (reportData) => exportService.exportPdf(reportData)));
  ipcMain.handle('reports:print', reportLogged('std_report', '/reports', 'Print', (reportData) => exportService.printReport(reportData)));

  // ---- Settings (Phase 13) --------------------------------------------------
  ipcMain.handle('settings:dataChecks:preview', safe((_e, kind) => dataChecksService.preview(kind)));
  ipcMain.handle('settings:dataChecks:apply', safe((_e, kind) => dataChecksService.apply(kind)));
  ipcMain.handle('settings:getAll', safe(() => settingsService.getAll()));
  ipcMain.handle('settings:setMany', safe((_e, payload) => settingsService.setMany(payload)));
  ipcMain.handle('settings:uploadImage', safe((_e, fieldKey) => settingsService.uploadImage(fieldKey)));
  ipcMain.handle('settings:removeImage', safe((_e, fieldKey) => settingsService.removeImage(fieldKey)));

  // ---- Audit Log (Phase 15) --------------------------------------------------
  ipcMain.handle('auditLogs:list', safe((_e, params) => auditLogService.list(params)));
  ipcMain.handle('auditLogs:actions', safe(() => auditLogService.listDistinctActions()));
  ipcMain.handle('auditLogs:recordTypes', safe(() => auditLogService.listDistinctRecordTypes()));

  // ---- Suppliers (Phase 19) --------------------------------------------------
  ipcMain.handle('suppliers:list', safe((_e, params) => supplierService.list(params)));
  ipcMain.handle('suppliers:get', safe((_e, id) => supplierService.get(id)));
  ipcMain.handle('suppliers:create', safe((_e, payload) => supplierService.create(payload)));
  ipcMain.handle('suppliers:update', safe((_e, id, payload) => supplierService.update(id, payload)));
  ipcMain.handle('suppliers:delete', safe((_e, id) => supplierService.remove(id)));
  ipcMain.handle('suppliers:options', safe(() => supplierService.options()));
  ipcMain.handle('suppliers:serviceTypes', safe(() => supplierService.SERVICE_TYPES));

  // ---- Supplier Ledger (Phase 19) ---------------------------------------------
  ipcMain.handle('supplierLedger:list', safe((_e, supplierId) => supplierLedgerService.list(supplierId)));
  ipcMain.handle('supplierLedger:getBalance', safe((_e, supplierId) => supplierLedgerService.getBalance(supplierId)));
  ipcMain.handle('supplierLedger:filteredView', safe((_e, supplierId, opts) => supplierLedgerService.filteredView(supplierId, opts)));
  ipcMain.handle('supplierLedger:transactionTypes', safe((_e, supplierId) => supplierLedgerService.transactionTypes(supplierId)));
  ipcMain.handle('supplierLedger:exportPdf', reportLogged('std_supplier_ledger', '/supplier-ledger', 'PDF', (reportData) => exportService.exportPdf(reportData)));
  ipcMain.handle('supplierLedger:exportCsv', reportLogged('std_supplier_ledger', '/supplier-ledger', 'CSV', (reportData) => exportService.exportCsv(reportData)));
  ipcMain.handle('supplierLedger:print', reportLogged('std_supplier_ledger', '/supplier-ledger', 'Print', (reportData) => exportService.printReport(reportData)));

  const advanceReturns=require('../services/advanceReturnService');
  ipcMain.handle('supplierAdvances:record',safe((_e,payload)=>advanceReturns.receive(payload,actingId())));
  ipcMain.handle('supplierAdvances:history',safe((_e,id)=>advanceReturns.history(id)));
  ipcMain.handle('supplierAdvances:void',safe((_e,id,reason)=>{
    const row=require('../../src/database/db').getDb().prepare("SELECT amount FROM supplier_advance_returns WHERE id=? AND status='Active'").get(id);
    if(!row||!String(reason||'').trim())throw Error('Select an active return and enter a reason.');
    const held=approvalService.gate('supplier_return_void',{amount:row.amount,summary:'Void supplier advance return #'+id,payload:{id,reason}},sessionService.current());
    return held||advanceReturns.reverse({id,reason},actingId());
  }));
  ipcMain.handle('supplierAdvances:deposits', safe((_e, f) => supplierAdvanceService.depositsBySupplier(f || {})));
  ipcMain.handle('supplierAdvances:available', safe((_e, supplierId) => supplierAdvanceService.availableAdvances(supplierId)));
  ipcMain.handle('supplierAdvances:listAll', safe((_e, params) => supplierAdvanceService.listAll(params)));
  ipcMain.handle('supplierAdvances:applicationsForInvoice', safe((_e, invoiceId) => supplierAdvanceService.applicationsForInvoice(invoiceId)));
  ipcMain.handle('supplierAdvances:applyToInvoice', safe((_e, payload) => supplierAdvanceService.applyToInvoice(payload)));
  ipcMain.handle('supplierAdvances:reverseApplication', safe((_e, applicationId) => supplierAdvanceService.reverseApplication(applicationId)));
  ipcMain.handle('supplierAdvances:summary', safe((_e, supplierId) => supplierAdvanceService.summary(supplierId)));

  // ---- Supplier Invoices (Phase 19) -------------------------------------------
  ipcMain.handle('supplierInvoices:list', safe((_e, params) => supplierInvoiceService.list(params)));
  ipcMain.handle('supplierInvoices:get', safe((_e, id) => supplierInvoiceService.get(id)));
  ipcMain.handle('supplierInvoices:listByBooking', safe((_e, bookingId) => supplierInvoiceService.listByBooking(bookingId)));
  ipcMain.handle('supplierInvoices:services', safe((_e,...args) => require('../services/billLinks').options(...args)));
  ipcMain.handle('supplierInvoices:link', safe((_e,...args) => require('../services/billLinks').link(...args)));
  ipcMain.handle('departures:desk',safe((_e,p)=>require('../services/departureDesk').desk(p)));
  ipcMain.handle('payroll:desk', safe((_e,p) => require('../services/payroll').desk(p)));
  ipcMain.handle('accounting:periodReport', safe((_e,...args) => require('../services/financeReview').periodReport(...args)));
  ipcMain.handle('accounting:chart', safe((_e,...args) => require('../services/financeReview').chart(...args)));
  ipcMain.handle('accounting:saveChart', safe((_e,...args) => require('../services/financeReview').saveChart(...args)));
  ipcMain.handle('accounting:bankCheck', safe((_e,...args) => require('../services/financeReview').bankCheck(...args)));
  ipcMain.handle('accounting:recordCheck', safe((_e,...args) => require('../services/financeReview').recordCheck(...args)));
  ipcMain.handle('supplierInvoices:create', safe((_e, payload) => supplierInvoiceService.create(payload)));
  ipcMain.handle('supplierInvoices:delete', safe((_e, id, reason) => supplierInvoiceService.remove(id, { reason, userId: actingId() })));

  // ---- Supplier Payments (Phase 19) -------------------------------------------
  ipcMain.handle('supplierPayments:list', safe((_e, params) => supplierPaymentService.list(params)));
  ipcMain.handle('supplierPayments:create', safe((_e, payload) => supplierPaymentService.create(payload)));
  ipcMain.handle('supplierPayments:void', safe((_e, id, reason) => {
    const p = require('../services/approvalService').lookup('supplier_payment', id);
    const held = require('../services/approvalService').gate('supplier_payment_void', { amount: p.amount, summary: `Void supplier payment SPAY-${String(id).padStart(5, '0')} of ${p.amount} (${p.label})`, payload: { id, reason } }, sessionService.current());
    return held || supplierPaymentService.remove(id, { reason, userId: actingId() });
  }));
  ipcMain.handle('supplierPayments:methods', safe(() => supplierPaymentService.PAYMENT_METHODS));

  // ---- Supplier Reports (Phase 19) --------------------------------------------
  ipcMain.handle('supplierReports:listTypes', safe(() => supplierReportService.listReportTypes()));
  ipcMain.handle('supplierReports:run', safe((_e, key, filters) => supplierReportService.run(key, filters)));
  ipcMain.handle('supplierReports:exportCsv', reportLogged('std_supplier_reports', '/supplier-reports', 'CSV', (reportData) => exportService.exportCsv(reportData)));
  ipcMain.handle('supplierReports:exportPdf', reportLogged('std_supplier_reports', '/supplier-reports', 'PDF', (reportData) => exportService.exportPdf(reportData)));
  ipcMain.handle('supplierReports:print', reportLogged('std_supplier_reports', '/supplier-reports', 'Print', (reportData) => exportService.printReport(reportData)));

  // ---- Bank & Cash Accounts (Phase 19 Finance - full module) -----------------
  const accountService = require('../services/accountService');
  ipcMain.handle('bankAccounts:list', safe((_e, opts) => accountService.listBank(opts ?? {})));
  ipcMain.handle('cashAccounts:list', safe((_e, opts) => accountService.listCash(opts ?? {})));
  const paymentAccount=require('../services/paymentAccountService');
  ipcMain.handle('accounts:previewMethod',safe((_e,p)=>paymentAccount.previewMethod(p)));
  ipcMain.handle('accounts:correctMethod',safe((_e,p)=>paymentAccount.correctMethod(p,sessionService.current().id)));
  ipcMain.handle('accounts:previewPaymentMove',safe((_e,p)=>paymentAccount.preview(p)));
  ipcMain.handle('accounts:movePayment',safe((_e,p)=>paymentAccount.change(p,sessionService.current().id)));
  const legacyAccounts = require('../services/legacyAccounts');
  ipcMain.handle('accounts:unlinked', safe((_e,p)=>legacyAccounts.list(p)));
  ipcMain.handle('accounts:previewLink', safe((_e,p)=>legacyAccounts.preview(p)));
  ipcMain.handle('accounts:previewCorrection', safe((_e,p)=>legacyAccounts.previewCorrection(p)));
  ipcMain.handle('accounts:correctLink', safe((_e,p)=>legacyAccounts.correct(p,sessionService.current().id)));
  ipcMain.handle('accounts:linkPayment', safe((_e,p)=>legacyAccounts.link(p,sessionService.current().id)));
  ipcMain.handle('accounts:get', safe((_e, type, id) => accountService.get(type, id)));
  ipcMain.handle('accounts:create', safe((_e, type, payload) => accountService.create(type, payload)));
  ipcMain.handle('accounts:update', safe((_e, type, id, payload) => accountService.update(type, id, payload)));
  ipcMain.handle('accounts:delete', safe((_e, type, id) => accountService.remove(type, id)));
  ipcMain.handle('accounts:deposit', safe((_e, payload) => accountService.manualDeposit(payload)));
  ipcMain.handle('accounts:withdraw', safe((_e, payload) => accountService.manualWithdrawal(payload)));
  ipcMain.handle('accounts:transfer', safe((_e, payload) => accountService.transfer(payload)));

  // ---- Refunds (Phase 19 Finance) ---------------------------------------------
  const refundService = require('../services/refundService');
  ipcMain.handle('refunds:list', safe((_e, params) => refundService.list(params)));
  ipcMain.handle('refunds:create', safe((_e, payload) => {
    if(payload?.ticket_event_id)payload={...payload,staff_id:actingId()};
    if(payload?.advance_source_id!=null){
      require('../services/paymentMethod').assertCompatible(payload.account_type,payload.payment_method);
      payload={...payload, staff_id:actingId(),payment_method:payload.account_type==='Cash'?'Cash':'Bank Transfer'};
      advanceReturns.check(require('../../src/database/db').getDb(),false,payload);
    }
    const held = require('../services/approvalService').gate('refund_create', { amount: payload.refund_amount, thresholdAmount: refundService.approvalAmount(payload), summary: `Refund of ${payload && payload.refund_amount} to customer #${payload && payload.customer_id}`+(payload?.cancellation_id?' · Cancellation #'+payload.cancellation_id+' · '+payload.reference:'')+(payload?.advance_source_id?' · Advance #'+payload.advance_source_id+' · '+payload.reference:''), payload }, sessionService.current());
    return held || refundService.create(payload);
  }));
  ipcMain.handle('refunds:delete', safe((_e, id, reason) => {
    const r = require('../services/approvalService').lookup('refund', id);
    const held = require('../services/approvalService').gate('refund_delete', { amount: r.amount, summary: `Void refund #${id} of ${r.amount} (${r.label})`, payload: { id, reason } }, sessionService.current());
    return held || refundService.remove(id, { reason, userId: actingId() });
  }));
  ipcMain.handle('approvals:list', safe((_e, f) => require('../services/approvalService').list(f || {}, sessionService.current())));
  ipcMain.handle('approvals:pendingCount', safe(() => require('../services/approvalService').pendingCount(sessionService.current())));
  ipcMain.handle('approvals:getConfig', safe(() => require('../services/approvalService').getConfig()));
  ipcMain.handle('approvals:setConfig', safe((_e, c) => require('../services/approvalService').setConfig(c || {}, actingId())));
  ipcMain.handle('approvals:decide', safe((_e, id, approve, note) => require('../services/approvalService').decide(id, !!approve, { note, user: sessionService.current() })));
  ipcMain.handle('approvals:cancel', safe((_e, id) => require('../services/approvalService').cancel(id, sessionService.current())));

  // ---- Accounting (Phase 19 Finance) -------------------------------------------
  const accountingService = require('../services/accountingService');
  ipcMain.handle('accounting:list', safe((_e, params) => accountingService.list(params)));
  ipcMain.handle('accounting:listAccounts', safe(() => accountingService.listAccounts()));
  ipcMain.handle('accounting:summary', safe((_e, params) => accountingService.summary(params)));
  ipcMain.handle('accounting:create', safe((_e, payload) => accountingService.create(payload)));
  ipcMain.handle('accounting:reverse', safe((_e, id) => accountingService.reverse(id)));

  // ---- Leads (Phase 19 CRM) ----------------------------------------------------
  ipcMain.handle('leads:list', safe((_e, params) => leadService.list(params)));
  ipcMain.handle('leads:pipeline', safe(() => leadService.pipeline()));
  ipcMain.handle('leads:get', safe((_e, id) => leadService.get(id)));
  ipcMain.handle('leads:create', safe((_e, payload) => leadService.create(payload)));
  ipcMain.handle('leads:update', safe((_e, id, payload) => leadService.update(id, payload)));
  ipcMain.handle('leads:addNote', safe((_e, id, note) => leadService.addNote(id, note)));
  ipcMain.handle('leads:findDuplicates', safe((_e, query) => leadService.findDuplicates(query)));
  ipcMain.handle('leads:convertToCustomer', safe((_e, id) => leadService.convertToCustomer(id)));
  ipcMain.handle('leads:delete', safe((_e, id) => leadService.remove(id)));
  ipcMain.handle('leads:stages', safe(() => leadService.STAGES));
  ipcMain.handle('leads:priorities', safe(() => leadService.PRIORITIES));

  // ---- Travellers (Phase 19 CRM) -------------------------------------------------
  ipcMain.handle('travellers:list', safe((_e, params) => travellerService.list(params)));
  ipcMain.handle('travellers:groups:list', safe((_e, params) => travellerService.listGroups(params)));
  ipcMain.handle('travellers:groups:get', safe((_e, params) => travellerService.getGroup(params)));
  ipcMain.handle('travellers:groups:save', safe((_e, payload) => travellerService.saveGroup(payload)));
  ipcMain.handle('travellers:groups:delete', safe((_e, params) => travellerService.deleteGroup(params)));
  ipcMain.handle('travellers:get', safe((_e, id) => travellerService.get(id)));
  ipcMain.handle('travellers:listByCustomer', safe((_e, customerId) => travellerService.listByCustomer(customerId)));
  ipcMain.handle('travellers:create', safe((_e, payload) => travellerService.create(payload)));
  ipcMain.handle('travellers:update', safe((_e, id, payload) => travellerService.update(id, payload)));
  ipcMain.handle('travellers:delete', safe((_e, id) => travellerService.remove(id)));
  ipcMain.handle('travellers:relationships', safe(() => travellerService.RELATIONSHIPS));
  ipcMain.handle('travellers:bookings:list', safe((_e, bookingId) => travellerService.listForBooking(bookingId)));
  ipcMain.handle('travellers:bookings:add', safe((_e, bookingId, travellerId, notes) => { travellerService.assertNotLead(bookingId, travellerId); return travellerService.addToBooking(bookingId, travellerId, notes); }));
  ipcMain.handle('travellers:bookings:remove', safe((_e, membershipId) => travellerService.removeFromBooking(membershipId)));

  // ---- Follow-ups (Phase 19 CRM) -------------------------------------------------
  ipcMain.handle('followups:list', safe((_e, params) => followUpService.list(params)));
  ipcMain.handle('followups:dueSoon', safe((_e, days) => followUpService.dueSoon(days)));
  ipcMain.handle('followups:get', safe((_e, id) => followUpService.get(id)));
  ipcMain.handle('followups:create', safe((_e, payload) => followUpService.create(payload)));
  ipcMain.handle('followups:update', safe((_e, id, payload) => followUpService.update(id, payload)));
  ipcMain.handle('followups:markStatus', safe((_e, id, status) => followUpService.markStatus(id, status)));
  ipcMain.handle('followups:delete', safe((_e, id) => followUpService.remove(id)));
  ipcMain.handle('followups:priorities', safe(() => followUpService.PRIORITIES));
  ipcMain.handle('followups:statuses', safe(() => followUpService.STATUSES));
  ipcMain.handle('followups:options', safe(() => followUpService.options()));
  ipcMain.handle('followups:log:create', safe((_e, payload) => followUpService.logContact(payload, (sessionService.current() || {}).id || null)));
  ipcMain.handle('followups:history:list', safe((_e, params) => followUpService.historyList(params)));
  ipcMain.handle('followups:history:delete', safe((_e, id) => followUpService.historyDelete(id)));

  // ---- Quotations (Phase 19 Sales) -----------------------------------------------
  // Cost price / expected profit are internal: the response filter (redaction.js) hides them, and on save a user
  // without View Profit cannot overwrite them (the service keeps the stored cost).
  const quotationActor = () => {
    let user = null;
    try { user = sessionService.current(); } catch (_) { user = null; }
    return { userId: user ? user.id : null, canSeeCost: !!(user && user.capabilities && user.capabilities.view_profit) };
  };
  ipcMain.handle('quotations:list', safe((_e, params) => quotationService.list(params)));
  ipcMain.handle('quotations:get', safe((_e, id) => quotationService.get(id)));
  ipcMain.handle('quotations:create', safe((_e, payload) => quotationService.create(payload, quotationActor())));
  ipcMain.handle('quotations:update', safe((_e, id, payload) => quotationService.update(id, payload, quotationActor())));
  ipcMain.handle('quotations:setStatus', safe((_e, id, status) => quotationService.setStatus(id, status)));
  ipcMain.handle('quotations:revise', safe((_e, id) => quotationService.revise(id)));
  ipcMain.handle('quotations:convertToBooking', safe((_e, id) => quotationService.convertToBooking(id)));
  ipcMain.handle('quotations:delete', safe((_e, id) => quotationService.remove(id)));
  ipcMain.handle('quotations:referenceOptions', safe((_e, params) => quotationService.referenceOptions(params)));
  ipcMain.handle('quotations:preview', safe((_e, id) => quotationDocumentService.buildQuotationHtml(id)));
  ipcMain.handle('quotations:generatePdf', safe(async (_e, id) => {
    const html = quotationDocumentService.buildQuotationHtml(id);
    const q = quotationService.get(id);
    return pdfService.savePdf(html, `${q.quotation_number}.pdf`, 'Save Quotation PDF');
  }));
  ipcMain.handle('quotations:print', safe(async (_e, id) => pdfService.printHtml(quotationDocumentService.buildQuotationHtml(id))));
  ipcMain.handle('quotations:statuses', safe(() => quotationService.STATUSES));
  ipcMain.handle('quotations:meta', safe(() => quotationService.meta()));

  // ---- Packages (Phase 20 - central Package Management: Umrah/Hajj/Tour/Custom) --
  ipcMain.handle('packages:list', safe((_e, params) => packageService.list(params)));
  ipcMain.handle('packages:get', safe((_e, id) => packageService.get(id)));
  const hidePackageCosts = () => !sessionService.current()?.capabilities?.view_supplier_costs;
  ipcMain.handle('packages:create', safe((_e, payload) => packageService.create(payload, hidePackageCosts())));
  ipcMain.handle('packages:update', safe((_e, id, payload) => packageService.update(id, payload, hidePackageCosts())));
  ipcMain.handle('packages:delete', safe((_e, id) => packageService.remove(id)));
  ipcMain.handle('packages:options', safe(() => packageService.options()));
  ipcMain.handle('packages:optionsByType', safe((_e, packageType) => packageService.optionsByType(packageType)));
  ipcMain.handle('packages:componentTypes', safe(() => packageService.COMPONENT_TYPES));
  ipcMain.handle('packages:packageTypes', safe(() => packageService.PACKAGE_TYPES));
  ipcMain.handle('packages:componentTypesByType', safe(() => packageService.COMPONENT_TYPES_BY_TYPE));

  // ---- Other Services (Phase 19 Operations) --------------------------------------
  ipcMain.handle('otherServices:list', safe((_e, params) => otherServiceService.list(params)));
  ipcMain.handle('otherServices:get', safe((_e, id) => otherServiceService.get(id)));
  ipcMain.handle('otherServices:create', safe((_e, payload) => otherServiceService.create(payload)));
  ipcMain.handle('otherServices:update', safe((_e, id, payload) => otherServiceService.update(id, payload)));
  ipcMain.handle('otherServices:delete', safe((_e, id) => otherServiceService.remove(id)));
  ipcMain.handle('otherServices:serviceTypes', safe(() => otherServiceService.SERVICE_TYPES));
  ipcMain.handle('otherServices:statuses', safe(() => otherServiceService.STATUSES));
  ipcMain.handle('otherServices:members:list', safe((_e, id) => otherServiceService.members.list(id)));
  ipcMain.handle('otherServices:members:save', safe((_e, id, members) => otherServiceService.members.save(id, members)));

  // ---- Tasks (Phase 19 Operations) -------------------------------------------------
  ipcMain.handle('tasks:list', safe((_e, params) => taskService.list(params)));
  ipcMain.handle('tasks:get', safe((_e, id) => taskService.get(id)));
  ipcMain.handle('tasks:dueSoon', safe((_e, days) => taskService.dueSoon(days)));
  ipcMain.handle('tasks:create', safe((_e, payload) => taskService.create(payload)));
  ipcMain.handle('tasks:update', safe((_e, id, payload) => taskService.update(id, payload)));
  ipcMain.handle('tasks:markStatus', safe((_e, id, status) => taskService.markStatus(id, status)));
  ipcMain.handle('tasks:delete', safe((_e, id) => taskService.remove(id)));
  ipcMain.handle('tasks:assignableUsers', safe(() => taskService.assignableUsers()));
  ipcMain.handle('tasks:priorities', safe(() => taskService.PRIORITIES));
  ipcMain.handle('tasks:statuses', safe(() => taskService.STATUSES));

  // ---- Deadline Engine (Phase 19 Operations) ---------------------------------------
  ipcMain.handle('deadlines:list', safe((_e, params) => deadlineService.list(params)));
  ipcMain.handle('deadlines:get', safe((_e, id) => deadlineService.get(id)));
  ipcMain.handle('deadlines:dueSoon', safe((_e, days) => deadlineService.dueSoon(days)));
  ipcMain.handle('deadlines:create', safe((_e, payload) => deadlineService.create(payload)));
  ipcMain.handle('deadlines:update', safe((_e, id, payload) => deadlineService.update(id, payload)));
  ipcMain.handle('deadlines:markStatus', safe((_e, id, status) => deadlineService.markStatus(id, status)));
  ipcMain.handle('deadlines:delete', safe((_e, id) => deadlineService.remove(id)));
  ipcMain.handle('deadlines:types', safe(() => deadlineService.DEADLINE_TYPES));
  ipcMain.handle('deadlines:statuses', safe(() => deadlineService.STATUSES));

  // ---- Upcoming Travel (Phase 19 Operations) ---------------------------------------
  ipcMain.handle('bookings:upcomingTravel', safe((_e, params) => bookingService.upcomingTravel(params)));

  // ---- Travel Calendar (Phase 19 Operations) ---------------------------------------
  ipcMain.handle('calendar:list', safe((_e, params) => calendarService.list(params)));
  ipcMain.handle('calendar:eventTypes', safe(() => calendarService.EVENT_TYPES));
  // Travel Calendar page (live events from the source records, manual events, reminders)
  ipcMain.handle('calendar:events', safe((_e, params) => travelCalendarService.events(params)));
  ipcMain.handle('calendar:stats', safe(() => travelCalendarService.stats()));
  ipcMain.handle('calendar:reminders', safe((_e, params) => travelCalendarService.reminders(params)));
  ipcMain.handle('calendar:filterOptions', safe(() => travelCalendarService.filterOptions()));
  ipcMain.handle('calendar:create', safe((_e, payload) => travelCalendarService.create(payload)));
  ipcMain.handle('calendar:update', safe((_e, key, payload) => travelCalendarService.update(key, payload)));
  ipcMain.handle('calendar:delete', safe((_e, key) => travelCalendarService.remove(key)));
  ipcMain.handle('calendar:reschedule', safe((_e, key, payload) => travelCalendarService.reschedule(key, payload)));
  ipcMain.handle('calendar:setStatus', safe((_e, key, status) => travelCalendarService.setStatus(key, status)));
  ipcMain.handle('calendar:addReminder', safe((_e, key, payload) => travelCalendarService.addReminder(key, payload)));
  // ---- Exchange rates, Agents, Commissions, Financial statements (Phase 21) ----
  const agentService = require('../services/agentService');
  const commissionService = require('../services/commissionService');
  const financialStatementsService = require('../services/financialStatementsService');
  const actingId = () => (sessionService.current() || {}).id || null;


  ipcMain.handle('agents:list', safe((_e, params) => agentService.list(params)));
  ipcMain.handle('agents:options', safe((_e, opts) => agentService.options(opts ?? {})));
  ipcMain.handle('agents:get', safe((_e, id) => agentService.get(id)));
  ipcMain.handle('agents:create', safe((_e, payload) => agentService.create(payload)));
  ipcMain.handle('agents:update', safe((_e, id, payload) => agentService.update(id, payload)));
  ipcMain.handle('agents:delete', safe((_e, id) => agentService.remove(id)));

  ipcMain.handle('commissions:list', safe((_e, params) => commissionService.list(params)));
  ipcMain.handle('commissions:get', safe((_e, id) => commissionService.get(id)));
  ipcMain.handle('commissions:summary', safe((_e, params) => commissionService.summary(params)));
  ipcMain.handle('commissions:create', safe((_e, payload) => commissionService.create({ ...payload, created_by: actingId() })));
  ipcMain.handle('commissions:update', safe((_e, id, payload) => commissionService.update(id, payload)));
  ipcMain.handle('commissions:approve', safe((_e, id) => commissionService.approve(id)));
  ipcMain.handle('commissions:pay', safe((_e, id, payload) => commissionService.pay(id, payload)));
  ipcMain.handle('commissions:reversePayment', safe((_e, id) => commissionService.reversePayment(id)));
  ipcMain.handle('commissions:cancel', safe((_e, id) => commissionService.cancel(id)));

  const tourCosting = require('../services/tourCostingService');
  ipcMain.handle('tourCosting:list', safe((_e, tourId) => tourCosting.list(tourId)));
  ipcMain.handle('tourCosting:add', safe((_e, tourId, p) => tourCosting.add(tourId, p)));
  ipcMain.handle('tourCosting:update', safe((_e, id, p) => tourCosting.update(id, p)));
  ipcMain.handle('tourCosting:remove', safe((_e, id) => tourCosting.remove(id)));
  ipcMain.handle('tourCosting:applyPrice', safe((_e, tourId) => tourCosting.applyPrice(tourId)));
  ipcMain.handle('tourCosting:importFromPackage', safe((_e, tourId, packageId) => tourCosting.importFromPackage(tourId, packageId)));
  ipcMain.handle('tourCosting:types', safe(() => tourCosting.TYPES));
  const tourItinerary = require('../services/tourItineraryService');
  ipcMain.handle('tourDays:list', safe((_e, tourId) => tourItinerary.list(tourId)));
  ipcMain.handle('tourDays:add', safe((_e, tourId, p) => tourItinerary.add(tourId, p)));
  ipcMain.handle('tourDays:update', safe((_e, id, p) => tourItinerary.update(id, p)));
  ipcMain.handle('tourDays:remove', safe((_e, id) => tourItinerary.remove(id)));
  ipcMain.handle('tourDays:copyFrom', safe((_e, tourId, sourceId) => tourItinerary.copyFrom(tourId, sourceId)));
  const ops = require('../services/umrahOpsService');
  function allowedRoom(id,action){
    const room=require('../../src/database/db').getDb().prepare('SELECT group_type FROM rooms WHERE id=?').get(id);
    if(!room||!sessionService.current().permissions[room.group_type.toLowerCase()]?.[action])throw Error('No access to this group room.');
    return id;
  }
  ipcMain.handle('groupOps:people', safe((_e, type, id) => ops.people(type, id)));
  ipcMain.handle('groupOps:checklist', safe((_e, type, id) => ops.checklist(type, id)));
  ipcMain.handle('groupOps:expiring', safe((_e, days) => ops.expiringDocuments(days).filter(row=>documentAccess(row,'view'))));
  ipcMain.handle('groupOps:profit', safe((_e, type, id) => ops.groupProfit(type, id)));
  ipcMain.handle('groupOps:setLeader', safe((_e, type, id, p) => ops.setLeader(type, id, p || {})));
  ipcMain.handle('groupOps:clearLeader', safe((_e, type, id) => ops.clearLeader(type, id)));
  function documentAccess(person,action){
    const user=sessionService.current();
    if(user.isOwner)return true;
    const customer=Number(person.customer_id??person.customerId);
    const traveller=Number(person.traveller_id??person.travellerId)||null;
    const db=require('../../src/database/db').getDb();
    return ['Hajj','Umrah'].some(type=>{
      const rights=user.permissions[type.toLowerCase()];
      if(!rights?.[action])return false;
      const members=type==='Hajj'?'hajj_group_pilgrims':'umrah_group_passengers';
      if(!traveller&&db.prepare('SELECT 1 FROM '+members+' WHERE customer_id=? LIMIT 1').get(customer))return true;
      const sql="SELECT b.id FROM bookings b WHERE b.group_id IS NOT NULL AND b.status<>'Cancelled' AND b.group_type=? AND b.customer_id=?";
      return !!(traveller?db.prepare(sql+' AND EXISTS(SELECT 1 FROM booking_travellers bt WHERE bt.booking_id=b.id AND bt.traveller_id=?)').get(type,customer,traveller):db.prepare(sql).get(type,customer));
    });
  }
  function checkGroupDoc(value,action){
    const person=typeof value==='object'?value:require('../../src/database/db').getDb().prepare('SELECT customer_id,traveller_id FROM person_documents WHERE id=?').get(value);
    if(!person||!documentAccess(person,action))throw Error('No permission for this passenger document.');
    return value;
  }
  ipcMain.handle('groupOps:documents', safe((_e,p) => ops.listDocuments(checkGroupDoc({customerId:p.customerId,travellerId:p.travellerId},'view'))));
  ipcMain.handle('groupOps:addDocument', safe((_e,p) => ops.addDocument(checkGroupDoc(p,'create'))));
  ipcMain.handle('groupOps:updateDocument', safe((_e,id,p) => ops.updateDocument(checkGroupDoc(Number(id),'edit'),p)));
  ipcMain.handle('groupOps:removeDocument', safe((_e,id) => ops.removeDocument(checkGroupDoc(Number(id),'delete'))));
  ipcMain.handle('groupOps:rooms', safe((_e, type, id) => ops.listRooms(type, id)));
  ipcMain.handle('groupOps:createRoom', safe((_e, p) => ops.createRoom(p)));
  ipcMain.handle('groupOps:updateRoom', safe((_e, id, p) => ops.updateRoom(allowedRoom(id,'edit'), p)));
  ipcMain.handle('groupOps:removeRoom', safe((_e, id) => ops.removeRoom(allowedRoom(id,'delete'))));
  ipcMain.handle('groupOps:assign', safe((_e, roomId, p) => ops.assign(allowedRoom(roomId,'edit'), p)));
  ipcMain.handle('groupOps:unassign', safe((_e, roomId, p) => ops.unassign(allowedRoom(roomId,'edit'), p)));
  ipcMain.handle('groupOps:manifestPreview', safe((_e, type, id) => ops.buildManifestHtml(type, id).html));
  ipcMain.handle('groupOps:manifestPrint', safe(async (_e, type, id) => pdfService.printHtml(ops.buildManifestHtml(type, id).html)));
  ipcMain.handle('groupOps:manifestPdf', safe(async (_e, type, id) => { const { html, suggestedName } = ops.buildManifestHtml(type, id); return pdfService.savePdf(html, suggestedName, 'Save Group Manifest'); }));
  ipcMain.handle('groupOps:roomingPreview', safe((_e, type, id) => ops.buildRoomingListHtml(type, id).html));
  ipcMain.handle('groupOps:roomingPrint', safe(async (_e, type, id) => pdfService.printHtml(ops.buildRoomingListHtml(type, id).html)));
  ipcMain.handle('groupOps:roomingPdf', safe(async (_e, type, id) => { const { html, suggestedName } = ops.buildRoomingListHtml(type, id); return pdfService.savePdf(html, suggestedName, 'Save Rooming List'); }));
  const groupLink = require('../services/groupLinkService');
  ipcMain.handle('groupOps:visaRollup', safe((_e, type, id) => groupLink.visaRollup(type, id)));
  ipcMain.handle('groupOps:syncVisaStatus', safe((_e, type, id) => groupLink.syncVisaStatus(type, id)));
  ipcMain.handle('groupOps:flightAllocation', safe((_e, type, id) => groupLink.flightAllocation(type, id)));
  ipcMain.handle('groupOps:setFlight', safe((_e, type, id, flightId, opts) => groupLink.setFlight(type, id, flightId, opts || {})));
  ipcMain.handle('groupOps:clearFlight', safe((_e, type, id) => groupLink.clearFlight(type, id)));
  const hotelMaster = require('../services/hotelMasterService');
  ipcMain.handle('hotelMaster:list', safe((_e, f) => hotelMaster.listHotels(f || {})));
  ipcMain.handle('hotelMaster:createHotel', safe((_e, p) => hotelMaster.createHotel(p || {})));
  ipcMain.handle('hotelMaster:updateHotel', safe((_e, id, p) => hotelMaster.updateHotel(id, p || {})));
  ipcMain.handle('hotelMaster:removeHotel', safe((_e, id) => hotelMaster.removeHotel(id)));
  ipcMain.handle('hotelMaster:rates', safe((_e, hotelId) => hotelMaster.listRates(hotelId)));
  ipcMain.handle('hotelMaster:addRate', safe((_e, hotelId, p) => hotelMaster.addRate(hotelId, p || {})));
  ipcMain.handle('hotelMaster:updateRate', safe((_e, id, p) => hotelMaster.updateRate(id, p || {})));
  ipcMain.handle('hotelMaster:removeRate', safe((_e, id) => hotelMaster.removeRate(id)));
  ipcMain.handle('hotelMaster:allotments', safe((_e, hotelId) => hotelMaster.listAllotments(hotelId)));
  ipcMain.handle('hotelMaster:addAllotment', safe((_e, hotelId, p) => hotelMaster.addAllotment(hotelId, p || {})));
  ipcMain.handle('hotelMaster:updateAllotment', safe((_e, id, p) => hotelMaster.updateAllotment(id, p || {})));
  ipcMain.handle('hotelMaster:removeAllotment', safe((_e, id) => hotelMaster.removeAllotment(id)));
  ipcMain.handle('hotelMaster:availability', safe((_e, p) => hotelMaster.availability(p || {})));
  ipcMain.handle('hotelMaster:quote', safe((_e, p) => hotelMaster.quote(p || {})));
  const receiptService = require('../services/receiptService');
  ipcMain.handle('payments:receiptPreview', safe((_e, id, lang) => receiptService.buildReceiptHtml(id, lang).html));
  ipcMain.handle('payments:receiptPrint', safe(async (_e, id, lang) => pdfService.printHtml(receiptService.buildReceiptHtml(id, lang).html)));
  ipcMain.handle('payments:receiptPdf', safe(async (_e, id, lang) => {
    const { html, suggestedName } = receiptService.buildReceiptHtml(id, lang);
    return pdfService.savePdf(html, suggestedName, 'Save Receipt');
  }));
  ipcMain.handle('supplierPayments:voucherPreview', safe((_e, id, lang) => receiptService.buildPaymentVoucherHtml(id, lang).html));
  ipcMain.handle('supplierPayments:voucherPrint', safe(async (_e, id, lang) => pdfService.printHtml(receiptService.buildPaymentVoucherHtml(id, lang).html)));
  ipcMain.handle('supplierPayments:voucherPdf', safe(async (_e, id, lang) => {
    const { html, suggestedName } = receiptService.buildPaymentVoucherHtml(id, lang);
    return pdfService.savePdf(html, suggestedName, 'Save Payment Voucher');
  }));
  const ticketService = require('../services/ticketService');
  function ticketFields(input){
    const p={...input};
    const user=sessionService.current();
    if(!user.capabilities?.view_supplier_costs){
      if(p.supplier_invoice_id||Number(p.supplier_amount))throw Error('Supplier costs permission required.');
      for(const key of ['supplier_cost','airline_commission','supplier_id'])delete p[key];
    }
    checkTravelPosting(p);
    return p;
  }
  ipcMain.handle('tickets:list', safe((_e, f) => ticketService.list(f || {})));
  ipcMain.handle('tickets:get', safe((_e, id) => ticketService.get(id)));
  ipcMain.handle('tickets:create', safe((_e, p) => ticketService.create(ticketFields(p))));
  ipcMain.handle('tickets:update', safe((_e, id, p) => ticketService.update(id, ticketFields(p))));
  ipcMain.handle('tickets:recordEvent', safe((_e, id, p) => ticketService.recordEvent(id, ticketFields(p), actingId())));
  ipcMain.handle('tickets:backfill', safe((_e,id) => ticketService.backfillFromFlights(id)));
  const currencyService = require('../services/currencyService');
  ipcMain.handle('currency:get', safe(() => { const code = currencyService.getCurrency(); return currencyService.info(code); }));
  ipcMain.handle('currency:list', safe(() => currencyService.listCurrencies()));
  ipcMain.handle('currency:set', safe((_e, code) => currencyService.setCurrency(code, actingId())));
  ipcMain.handle('accounting:balancingAccounts', safe(() => accountingService.balancingAccounts()));
  const creditNoteService = require('../services/creditNoteService');
  ipcMain.handle('creditNotes:list', safe((_e, f) => creditNoteService.list({ ...(f || {}), partyType: 'customer' })));
  ipcMain.handle('creditNotes:createCredit', safe((_e, p) => creditNoteService.createCustomerCredit(p, actingId())));
  ipcMain.handle('creditNotes:createDebit', safe((_e, p) => creditNoteService.createCustomerDebit(p, actingId())));
  ipcMain.handle('creditNotes:void', safe((_e, id, reason) => creditNoteService.voidNote(id, { reason, userId: actingId() })));
  ipcMain.handle('supplierCreditNotes:list', safe((_e, f) => creditNoteService.list({ ...(f || {}), partyType: 'supplier' })));
  ipcMain.handle('supplierCreditNotes:create', safe((_e, p) => creditNoteService.createSupplierCredit(p, actingId())));
  ipcMain.handle('supplierCreditNotes:void', safe((_e, id, reason) => creditNoteService.voidNote(id, { reason, userId: actingId() })));
  const creditLimitService = require('../services/creditLimitService');
  ipcMain.handle('customers:creditCheck', safe((_e, id) => creditLimitService.checkCustomer(id)));
  ipcMain.handle('suppliers:creditCheck', safe((_e, id) => creditLimitService.checkSupplier(id)));
  const voidArchive = require('../services/voidArchive');
  ipcMain.handle('voided:list', safe((_e, filters) => voidArchive.list(filters || {})));
  const periodLockService = require('../services/periodLockService');
  ipcMain.handle('periodLock:status', safe(() => periodLockService.status()));
  ipcMain.handle('periodLock:preview', safe((_e, closeDate) => {
    const bs = financialStatementsService.balanceSheet({ asOf: closeDate });
    return { close_date: closeDate, base_currency: bs.base_currency, profit_to_carry_forward: bs.profit_to_date, balanced: bs.balanced };
  }));
  ipcMain.handle('periodLock:setManualLock', safe((_e, date) => periodLockService.setManualLock(date, actingId())));
  ipcMain.handle('periodLock:closeYear', safe((_e, payload) => periodLockService.closeYear({ ...payload, userId: actingId() })));
  ipcMain.handle('periodLock:reopenLastClose', safe(() => periodLockService.reopenLastClose(actingId())));

  ipcMain.handle('financialStatements:accounts', safe(() => financialStatementsService.listAccounts()));
  ipcMain.handle('financialStatements:generalLedger', safe((_e, params) => financialStatementsService.generalLedger(params)));
  ipcMain.handle('financialStatements:cashFlow', safe((_e, params) => financialStatementsService.cashFlow(params || {})));
  ipcMain.handle('financialStatements:trialBalance', safe((_e, params) => financialStatementsService.trialBalance(params)));
  ipcMain.handle('financialStatements:balanceSheet', safe((_e, params) => financialStatementsService.balanceSheet(params)));
  ipcMain.handle('financialStatements:reconcile', safe(() => financialStatementsService.reconcileCashAndBank()));
  ipcMain.handle('financialStatements:exportPdf', reportLogged('std_statements', '/general-ledger', 'PDF', (reportData) => exportService.exportPdf(reportData)));
  ipcMain.handle('financialStatements:exportCsv', reportLogged('std_statements', '/general-ledger', 'CSV', (reportData) => exportService.exportCsv(reportData)));
  ipcMain.handle('financialStatements:preview', safe((_e, reportData) => exportService.buildReportHtml(reportData)));
  ipcMain.handle('financialStatements:print', reportLogged('std_statements', '/general-ledger', 'Print', (reportData) => exportService.printReport(reportData)));
}

module.exports = { registerIpcHandlers };