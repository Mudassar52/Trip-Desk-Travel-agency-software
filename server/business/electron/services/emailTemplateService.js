const { getDb } = require('../../src/database/db');
const ctx = require('./emailContextService');
const settingsService = require('./emailSettingsService');
const { sanitizeHtml, safeHeader } = require('./emailValidation');

/**
 * Email templates (Email project, Phase 2). 12 predefined templates are seeded once (by system_key); they can be edited, disabled,
 * duplicated and set as default, but not deleted. Custom templates can be created, edited, duplicated and deleted.
 * Templates only hold {{placeholders}}; they are filled from real ERP records by emailContextService at preview/compose time.
 */
const CATEGORIES = ['Welcome', 'Inquiry', 'Quotation', 'Booking', 'Invoice', 'Payment', 'Reminder', 'Travel', 'Visa', 'Umrah', 'General'];
const RULES = ['welcome', 'inquiry', 'quotation', 'booking_confirmation', 'invoice_created', 'payment_confirmation', 'payment_due', 'payment_overdue',
  'flight_reminder', 'hotel_reminder', 'visa_update', 'umrah_reminder'];

const p = (t) => `<p>${t}</p>`;
const SYSTEM_TEMPLATES = [
  ['welcome', 'Welcome Email', 'Welcome', 'welcome', 'Welcome to {{company_name}}',
    p('Dear {{customer_name}},') + p('Welcome to {{company_name}}! Thank you for choosing us for your travel needs. We are glad to have you with us.') + p('If you need any help, call us on {{company_phone}} or reply to this email.')],
  ['inquiry', 'Inquiry Confirmation', 'Inquiry', 'inquiry', 'We have received your inquiry',
    p('Dear {{customer_name}},') + p('Thank you for contacting {{company_name}}. We have received your inquiry and a member of our team will get back to you shortly.') + p('For anything urgent please call {{company_phone}}.')],
  ['quotation', 'Quotation', 'Quotation', 'quotation', 'Your travel quotation from {{company_name}}',
    p('Dear {{customer_name}},') + p('Thank you for your interest in <strong>{{package_name}}</strong>. Please find your quotation attached.') + p('Please contact us on {{company_phone}} if you would like any changes.')],
  ['booking_confirmation', 'Booking Confirmation', 'Booking', 'booking_confirmation', 'Booking confirmed - {{booking_number}}',
    p('Dear {{customer_name}},') + p('We are pleased to confirm your booking <strong>{{booking_number}}</strong> for <strong>{{package_name}}</strong>.') + p('Travel date: <strong>{{travel_date}}</strong><br>Booking date: {{booking_date}}') + p('Thank you for choosing {{company_name}}.')],
  ['invoice', 'Invoice', 'Invoice', 'invoice_created', 'Invoice {{invoice_number}} from {{company_name}}',
    p('Dear {{customer_name}},') + p('Please find attached invoice <strong>{{invoice_number}}</strong> for {{invoice_amount}}.') + p('Amount paid so far: {{paid_amount}}<br>Balance due: <strong>{{remaining_balance}}</strong><br>Due date: {{due_date}}')],
  ['payment_confirmation', 'Payment Confirmation', 'Payment', 'payment_confirmation', 'Payment received - invoice {{invoice_number}}',
    p('Dear {{customer_name}},') + p('Thank you. We have received your payment towards invoice <strong>{{invoice_number}}</strong>.') + p('Total invoice: {{invoice_amount}}<br>Paid to date: {{paid_amount}}<br>Remaining balance: {{remaining_balance}}<br>Status: {{payment_status}}')],
  ['payment_reminder', 'Payment Reminder', 'Reminder', 'payment_due', 'Payment reminder - invoice {{invoice_number}}',
    p('Dear {{customer_name}},') + p('This is a friendly reminder that invoice <strong>{{invoice_number}}</strong> has a balance of <strong>{{remaining_balance}}</strong> due on <strong>{{due_date}}</strong>.') + p('Please ignore this message if you have already paid.')],
  ['overdue_reminder', 'Overdue Reminder', 'Reminder', 'payment_overdue', 'Overdue payment - invoice {{invoice_number}}',
    p('Dear {{customer_name}},') + p('Invoice <strong>{{invoice_number}}</strong> was due on {{due_date}} and a balance of <strong>{{remaining_balance}}</strong> is still outstanding.') + p('Please arrange payment at your earliest convenience, or contact us on {{company_phone}} if you have any questions.')],
  ['flight_reminder', 'Flight Reminder', 'Travel', 'flight_reminder', 'Flight reminder - {{airline_name}} {{flight_number}}',
    p('Dear {{customer_name}},') + p('Your flight <strong>{{airline_name}} {{flight_number}}</strong> is coming up (travel date: {{travel_date}}). Please keep your passport and documents ready and arrive at the airport in good time.') + p('Booking: {{booking_number}}')],
  ['hotel_reminder', 'Hotel Reminder', 'Travel', 'hotel_reminder', 'Hotel check-in reminder - {{hotel_name}}',
    p('Dear {{customer_name}},') + p('Your hotel check-in at <strong>{{hotel_name}}</strong> is coming up. Booking: {{booking_number}}.') + p('Please keep your booking details and identity documents ready.')],
  ['visa_update', 'Visa Update', 'Visa', 'visa_update', 'Visa update - {{visa_status}}',
    p('Dear {{customer_name}},') + p('This is an update on your visa application. Current status: <strong>{{visa_status}}</strong>.') + p('Booking: {{booking_number}}. Contact us on {{company_phone}} for any questions.')],
  ['umrah_reminder', 'Umrah Travel Reminder', 'Umrah', 'umrah_reminder', 'Umrah travel reminder - {{package_name}}',
    p('Dear {{customer_name}},') + p('Your Umrah journey with <strong>{{package_name}}</strong> is approaching (departure: <strong>{{travel_date}}</strong>). Please keep your passport, visa and booking documents ready.') + p('Booking: {{booking_number}}. We are here to help on {{company_phone}}.')]
];

/** Inserts any predefined template that is not there yet. Safe to call on every start; never touches an edited one. */
function ensureSystemTemplates() {
  const db = getDb();
  const ins = db.prepare(
    `INSERT OR IGNORE INTO email_templates (system_key, name, category, subject, body_html, automation_rule, is_default, is_enabled, is_system)
     VALUES (?, ?, ?, ?, ?, ?, 1, 1, 1)`
  );
  db.transaction(() => { for (const [key, name, cat, rule, subject, body] of SYSTEM_TEMPLATES) ins.run(key, name, cat, subject, body, rule); })();
}

function validate(t, { partial = false } = {}) {
  const name = String(t.name == null ? '' : t.name).trim();
  const subject = safeHeader(t.subject, 'Subject');
  const body = String(t.body_html == null ? '' : t.body_html);
  if (!partial || t.name !== undefined) if (!name) throw new Error('Give the template a name.');
  if (!partial || t.subject !== undefined) if (!subject) throw new Error('The template needs a subject.');
  if (!partial || t.body_html !== undefined) if (!body.trim()) throw new Error('The template body is empty.');
  const category = t.category || 'General';
  if (!CATEGORIES.includes(category)) throw new Error('Unknown template category.');
  if (t.automation_rule && !RULES.includes(t.automation_rule)) throw new Error('Unknown automation rule.');
  const bad = ctx.unknownPlaceholders(`${subject} ${body}`);
  if (bad.length) throw new Error(`Unknown placeholder: ${bad.map((b) => `{{${b}}}`).join(', ')}. Use the insert list to avoid typing mistakes.`);
  return { name, subject, body_html: sanitizeHtml(body), category, automation_rule: t.automation_rule || null };
}

const audit = (userId, action, id, desc) => getDb().prepare('INSERT INTO audit_logs (user_id, action, record_type, record_id, description) VALUES (?, ?, ?, ?, ?)').run(userId || null, action, 'email_template', id, desc);
const list = () => getDb().prepare('SELECT * FROM email_templates ORDER BY is_system DESC, category, name').all();
const get = (id) => getDb().prepare('SELECT * FROM email_templates WHERE id = ?').get(id) || null;
function must(id) { const t = get(id); if (!t) throw new Error('Template not found.'); return t; }

function oneDefaultPerRule(db, id, rule) {
  if (rule) db.prepare('UPDATE email_templates SET is_default = 0 WHERE automation_rule = ? AND id <> ?').run(rule, id);
}

function save(payload, userId = null) {
  const db = getDb();
  const clean = validate(payload);
  if (payload.id) {
    const cur = must(payload.id);
    db.transaction(() => {
      db.prepare("UPDATE email_templates SET name=?, category=?, subject=?, body_html=?, automation_rule=?, updated_at=datetime('now') WHERE id=?")
        .run(clean.name, clean.category, clean.subject, clean.body_html, clean.automation_rule, cur.id);
      audit(userId, 'Email Template Updated', cur.id, clean.name);
    })();
    return get(cur.id);
  }
  const id = db.prepare('INSERT INTO email_templates (name, category, subject, body_html, automation_rule, is_default, is_enabled, is_system) VALUES (?, ?, ?, ?, ?, 0, 1, 0)')
    .run(clean.name, clean.category, clean.subject, clean.body_html, clean.automation_rule).lastInsertRowid;
  audit(userId, 'Email Template Created', id, clean.name);
  return get(id);
}

function duplicate(id, userId = null) {
  const t = must(id);
  const newId = getDb().prepare('INSERT INTO email_templates (name, category, subject, body_html, automation_rule, is_default, is_enabled, is_system) VALUES (?, ?, ?, ?, ?, 0, 1, 0)')
    .run(`${t.name} (copy)`, t.category, t.subject, t.body_html, t.automation_rule).lastInsertRowid;
  audit(userId, 'Email Template Duplicated', newId, `from #${t.id} ${t.name}`);
  return get(newId);
}

function remove(id, userId = null) {
  const t = must(id);
  if (t.is_system) throw new Error('Predefined templates cannot be deleted. You can disable or edit them instead.');
  getDb().prepare('DELETE FROM email_templates WHERE id = ?').run(id);
  audit(userId, 'Email Template Deleted', id, t.name);
  return { success: true };
}

function setEnabled(id, enabled, userId = null) {
  const t = must(id);
  const db = getDb();
  db.transaction(() => {
    // A disabled template cannot stay the default for its automation.
    db.prepare("UPDATE email_templates SET is_enabled=?, is_default = CASE WHEN ? = 0 THEN 0 ELSE is_default END, updated_at=datetime('now') WHERE id=?").run(enabled ? 1 : 0, enabled ? 1 : 0, id);
    audit(userId, enabled ? 'Email Template Enabled' : 'Email Template Disabled', id, t.name);
  })();
  return get(id);
}

function setDefault(id, userId = null) {
  const t = must(id); const db = getDb();
  if (!t.is_enabled) throw new Error('Enable the template before making it the default.');
  db.transaction(() => {
    db.prepare("UPDATE email_templates SET is_default=1, updated_at=datetime('now') WHERE id=?").run(id);
    oneDefaultPerRule(db, id, t.automation_rule);
    if (!t.automation_rule) db.prepare('UPDATE email_templates SET is_default = 0 WHERE category = ? AND automation_rule IS NULL AND id <> ?').run(t.category, id);
    audit(userId, 'Email Template Default Set', id, t.name);
  })();
  return get(id);
}

function assignToRule(id, rule, userId = null) {
  const t = must(id);
  if (rule && !RULES.includes(rule)) throw new Error('Unknown automation rule.');
  const db = getDb();
  db.transaction(() => {
    db.prepare("UPDATE email_templates SET automation_rule=?, updated_at=datetime('now') WHERE id=?").run(rule || null, id);
    audit(userId, 'Email Template Assigned', id, `${t.name} -> ${rule || 'none'}`);
  })();
  return get(id);
}

/** Wraps a body in the company greeting layout: body, signature, footer (from Email Settings, falling back to the agency details). */
function applyLayout(bodyHtml) {
  const c = settingsService.getCompanyIdentity();
  const esc = (s) => String(s).replace(/[&<>"']/g, (x) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[x]));
  const nl = (s) => esc(s).replace(/\r?\n/g, '<br>');
  const sig = c.email_signature ? `<p style="margin-top:20px">${nl(c.email_signature)}</p>` : (c.company_name ? `<p style="margin-top:20px">Kind regards,<br><strong>${esc(c.company_name)}</strong></p>` : '');
  const foot = c.email_footer ? `<hr style="border:none;border-top:1px solid #dde3ea;margin:18px 0 8px"><p style="font-size:12px;color:#6b7785">${nl(c.email_footer)}</p>` : '';
  return `<div style="font-family:Arial,Helvetica,sans-serif;font-size:14px;line-height:1.55;color:#1f2933">${bodyHtml}${sig}${foot}</div>`;
}

/**
 * Renders a template against real ERP records. Returns { subject, body_html, missing[], to, customerId, bookingId, invoiceId }.
 * `missing` lists placeholders the records could not fill; the text keeps those as {{name}} and the send step REFUSES to send it.
 */
function render(templateId, ids = {}, { layout = true } = {}) {
  const t = must(templateId);
  const c = ctx.buildContext(ids);
  const subject = ctx.fill(t.subject, c.values);
  const body = ctx.fill(t.body_html, c.values, { html: true });
  const missing = [...new Set([...subject.missing, ...body.missing])];
  return {
    template_id: t.id, subject: subject.text, body_html: layout ? applyLayout(body.text) : body.text, missing,
    to: c.values.customer_email || '', customerId: c.customerId, bookingId: c.bookingId, invoiceId: c.invoiceId, category: t.category
  };
}

module.exports = { CATEGORIES, RULES, ensureSystemTemplates, list, get, save, duplicate, remove, setEnabled, setDefault, assignToRule, render, applyLayout, placeholders: () => ctx.PLACEHOLDERS };
