const { getDb } = require('../../src/database/db');
const { formatMoney } = require('./moneyFormat');
const settingsService = require('./emailSettingsService');

/**
 * Email context engine (Email project, Phase 2 version): reads the REAL ERP records for ONE email and returns only the
 * placeholder values that email may use. Nothing is invented - a value the records do not hold is null, and a template that needs it is
 * reported as "missing" so the person fixes the record instead of sending a wrong or half-empty email.
 * It exposes the 19 placeholders only; no other customer data leaves this file.
 */
const PLACEHOLDERS = [
  'customer_name', 'customer_email', 'booking_number', 'booking_date', 'travel_date', 'package_name', 'invoice_number', 'invoice_amount',
  'paid_amount', 'remaining_balance', 'due_date', 'payment_status', 'flight_number', 'airline_name', 'hotel_name', 'visa_status',
  'company_name', 'company_phone', 'company_email'
];
const REFERENCE_TABLES = { Umrah: ['umrah_packages', 'package_name'], Hajj: ['hajj_packages', 'package_name'], Tour: ['tours', 'tour_name'] };
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** '2026-12-05' or '2026-12-05 10:00:00' -> '05 Dec 2026' (date only, no timezone shift: these are calendar dates). */
function fmtDate(v) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(v || ''));
  return m ? `${m[3]} ${MONTHS[Number(m[2]) - 1]} ${m[1]}` : null;
}
const nonEmpty = (v) => (v == null || String(v).trim() === '' ? null : String(v).trim());

/**
 * ids: { customerId?, bookingId?, invoiceId? }. Returns { values, customerId, bookingId, invoiceId }.
 * Throws if the ids point at different customers or the records do not exist.
 */
function buildContext({ customerId, bookingId, invoiceId, leadId, quotationId } = {}) {
  const db = getDb();
  const v = Object.fromEntries(PLACEHOLDERS.map((k) => [k, null]));
  let invoice = null; let booking = null; let customer = null;
  if (invoiceId) { invoice = db.prepare('SELECT * FROM invoices WHERE id = ?').get(invoiceId); if (!invoice) throw new Error('That invoice does not exist.'); }
  if (bookingId) { booking = db.prepare('SELECT * FROM bookings WHERE id = ?').get(bookingId); if (!booking) throw new Error('That booking does not exist.'); }
  if (invoice && !booking && invoice.booking_id) booking = db.prepare('SELECT * FROM bookings WHERE id = ?').get(invoice.booking_id);
  if (invoice && booking && invoice.booking_id && invoice.booking_id !== booking.id) throw new Error('That invoice belongs to a different booking.');
  let quotation = null;
  if (quotationId) { quotation = db.prepare('SELECT * FROM quotations WHERE id = ?').get(quotationId); if (!quotation) throw new Error('That quotation does not exist.'); }
  const ids = [customerId, booking && booking.customer_id, invoice && invoice.customer_id, quotation && quotation.customer_id].filter(Boolean).map(Number);
  if (new Set(ids).size > 1) throw new Error('The customer, booking and invoice selected do not belong to the same customer.');
  if (ids.length) customer = db.prepare('SELECT id, full_name, email FROM customers WHERE id = ?').get(ids[0]);
  if (ids.length && !customer) throw new Error('That customer does not exist.');

  if (leadId && !customer) {   // an inquiry: the person is a lead, not yet a customer
    const lead = db.prepare('SELECT full_name, email FROM leads WHERE id = ?').get(leadId);
    if (!lead) throw new Error('That inquiry does not exist.');
    v.customer_name = nonEmpty(lead.full_name); v.customer_email = nonEmpty(lead.email);
  }
  if (customer) { v.customer_name = nonEmpty(customer.full_name); v.customer_email = nonEmpty(customer.email); }
  if (booking) {
    v.booking_number = nonEmpty(booking.booking_code);
    v.booking_date = fmtDate(booking.booking_date);
    v.travel_date = fmtDate(booking.departure_date);
    const ref = REFERENCE_TABLES[booking.booking_type];
    if (ref && booking.reference_id) {
      const row = db.prepare(`SELECT ${ref[1]} AS label FROM ${ref[0]} WHERE id = ?`).get(booking.reference_id);
      v.package_name = nonEmpty(row && row.label);
    }
    if (!v.package_name) v.package_name = nonEmpty(booking.destination);
    const flight = db.prepare("SELECT airline, flight_number FROM flights WHERE booking_id = ? AND COALESCE(status,'') <> 'Cancelled' ORDER BY departure_date, departure_time LIMIT 1").get(booking.id);
    if (flight) { v.flight_number = nonEmpty(flight.flight_number); v.airline_name = nonEmpty(flight.airline); }
    const hotel = db.prepare('SELECT hotel_name FROM hotels WHERE booking_id = ? ORDER BY check_in LIMIT 1').get(booking.id);
    if (hotel) v.hotel_name = nonEmpty(hotel.hotel_name);
    const visa = db.prepare('SELECT status FROM visa_applications WHERE booking_id = ? ORDER BY id DESC LIMIT 1').get(booking.id);
    if (visa) v.visa_status = nonEmpty(visa.status);
  }
  if (quotation) {
    if (!v.package_name) v.package_name = nonEmpty(quotation.destination);
    if (!v.travel_date) v.travel_date = fmtDate(quotation.travel_date_from);
  }
  if (invoice) {
    v.invoice_number = nonEmpty(invoice.invoice_number);
    v.invoice_amount = formatMoney(invoice.total);
    v.paid_amount = formatMoney(invoice.paid_amount);
    v.remaining_balance = formatMoney(invoice.remaining_amount);
    v.due_date = fmtDate(invoice.due_date);
    v.payment_status = nonEmpty(invoice.status);
  }
  const c = settingsService.getCompanyIdentity();
  v.company_name = nonEmpty(c.company_name); v.company_phone = nonEmpty(c.company_phone); v.company_email = nonEmpty(c.company_email);
  return { values: v, customerId: customer ? customer.id : null, bookingId: booking ? booking.id : null, invoiceId: invoice ? invoice.id : null };
}

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

/** Fills {{placeholders}}. Values are HTML-escaped when `html` is true. Unknown or empty ones stay as {{name}} and are listed in `missing`. */
function fill(text, values, { html = false } = {}) {
  const missing = new Set();
  const out = String(text == null ? '' : text).replace(/\{\{\s*([a-z_]+)\s*\}\}/gi, (m, key) => {
    const k = key.toLowerCase();
    const val = PLACEHOLDERS.includes(k) ? values[k] : null;
    if (val == null || val === '') { missing.add(k); return m; }
    return html ? esc(val) : String(val);
  });
  return { text: out, missing: [...missing] };
}

/** Placeholders written in a text that are not in the allowed list (typos like {{custmer_name}}). */
function unknownPlaceholders(text) {
  const bad = new Set();
  for (const m of String(text || '').matchAll(/\{\{\s*([A-Za-z0-9_]+)\s*\}\}/g)) if (!PLACEHOLDERS.includes(m[1].toLowerCase())) bad.add(m[1]);
  return [...bad];
}

module.exports = { PLACEHOLDERS, buildContext, fill, unknownPlaceholders, fmtDate };
