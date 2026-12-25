const { getDb } = require('../../src/database/db');
const { isLeadDuplicate } = require('./bookingMembers');
const settingsService = require('./settingsService');
const currencyService = require('./currencyService');
const docLanguage = require('./documentLanguage');
const { escapeHtml } = require('./templateEngine');
const { brandHtml, themeCss, signaturesHtml } = require('./voucherTheme');

// Voucher Generator (master prompt section 12 + Vouchers tab of Booking 360).
// Vouchers are their own simple document type — deliberately NOT built on the
// invoice template engine, so nothing here can ever affect the invoice's
// design. They print/PDF through the same generic pdfService the invoices use.

const { formatMoney } = require('./moneyFormat');
const money = (n) => formatMoney(n);

function requireBooking(db, id) {
  const b = db.prepare(
    `SELECT bk.*, c.full_name AS customer_name, c.phone AS customer_phone, c.email AS customer_email
     FROM bookings bk JOIN customers c ON c.id = bk.customer_id WHERE bk.id = ?`
  ).get(id);
  if (!b) throw new Error('Booking not found.');
  return b;
}

/** Other people travelling on the booking (family / group members), so the voucher lists everyone and not only the lead customer. */
function otherTravellersHtml(db, bookingId) {
  const lead = db.prepare('SELECT c.full_name, c.passport_number FROM bookings b JOIN customers c ON c.id = b.customer_id WHERE b.id = ?').get(bookingId);
  const rows = db.prepare(
    `SELECT t.full_name, t.relationship, t.passport_number FROM booking_travellers bt
     JOIN travellers t ON t.id = bt.traveller_id WHERE bt.booking_id = ? ORDER BY bt.id`
  ).all(bookingId).filter((t) => !isLeadDuplicate(lead, t)); // the booking holder is never listed twice
  if (rows.length === 0) return '';
  const lines = rows.map((r, i) => [`Traveller ${i + 2}`, [r.full_name, r.relationship && `(${r.relationship})`, require('./travelRules')(db.prepare('SELECT * FROM bookings WHERE id=?').get(bookingId)).passport&&r.passport_number && `Passport ${r.passport_number}`].filter(Boolean).join(' ')]);
  return `<p class="section-title">Other Travellers / Guests</p>${kv(lines)}`;
}

/** Guests staying at THIS hotel with their room numbers (when a guest list was saved); otherwise everyone on the booking. */
function hotelGuestsHtml(db, hotel, booking) {
  const saved = db.prepare(
    `SELECT hg.is_lead, hg.room_number, t.full_name, t.relationship, t.passport_number
     FROM hotel_guests hg LEFT JOIN travellers t ON t.id = hg.traveller_id WHERE hg.hotel_id = ? ORDER BY hg.is_lead DESC, hg.id`
  ).all(hotel.id);
  if (saved.length === 0) return otherTravellersHtml(db, booking.id);
  const leadRec = db.prepare('SELECT full_name, passport_number FROM customers WHERE id = ?').get(booking.customer_id);
  for (let i = saved.length - 1; i >= 0; i--) if (!saved[i].is_lead && isLeadDuplicate(leadRec, saved[i])) saved.splice(i, 1);
  const lines = saved.map((g, i) => [
    `Guest ${i + 1}`,
    [g.is_lead ? booking.customer_name : g.full_name, g.is_lead ? '(Lead)' : g.relationship && `(${g.relationship})`, g.room_number && `— Room ${g.room_number}`].filter(Boolean).join(' ')
  ]);
  return `<p class="section-title">Guests &amp; Room Allocation</p>${kv(lines)}`;
}

function shell(title, agencyHtml, bodyHtml, footerNote, lang = 'en', signatures = null, financial = false) {
  const docLang = docLanguage.normLang(lang);
  const rtl = docLang === 'ur';
  const fontStack = docLang === 'en' ? "'Segoe UI', Arial, sans-serif" : docLanguage.URDU_FONTS;
  // Same look as the Voucher Management page (voucherTheme.js): the agency block is the shared header, the title sits on the right.
  return `<!DOCTYPE html><html${rtl ? ' dir="rtl" lang="ur"' : ''}><head><meta charset="utf-8" />
<title>${escapeHtml(title)}</title>
<style>${themeCss({ rtl, fontStack })}</style></head><body class="${docLang==='both'?'bilingual':''}">
  <div class="vh">
    ${agencyHtml}
    <div class="vh-title"><h1><span>${escapeHtml(title)}</span></h1></div>
  </div>
  <div style="margin-top:6px">${bodyHtml}</div>
  ${footerNote ? `<div class="notice">${escapeHtml(footerNote)}</div>` : ''}
  ${signatures ? signaturesHtml(signatures, require('./settingsService').getAll(), docLang) : ''}
  <div class="footer"><span>${escapeHtml(docLanguage.label(docLang, 'Generated on'))} <bdi dir="ltr">${new Date().toLocaleDateString('sv-SE',{timeZone:'Asia/Karachi'})}</bdi>${financial?'':' · '+escapeHtml(docLanguage.label(docLang, 'this voucher is not a financial invoice.'))}</span></div>
</body></html>`;
}

function agencyBlockHtml(settings) {
  return brandHtml(settings);
}

function kv(rows, lang = 'en') {
  return `<table class="kv">${rows
    .filter(([, v]) => v !== undefined)
    .map(([label, value]) => `<tr><th scope="row" class="label">${escapeHtml(docLanguage.label(lang, label))}</th><td><bdi>${escapeHtml(value ?? '—')}</bdi></td></tr>`)
    .join('')}</table>`;
}

/** Builds the printable HTML for one hotel row on a booking. */
function buildHotelVoucherHtml(bookingId, hotelId) {
  const db = getDb();
  const booking = requireBooking(db, bookingId);
  const hotel = db.prepare('SELECT * FROM hotels WHERE id = ? AND booking_id = ?').get(hotelId, bookingId);
  if (!hotel) throw new Error('Hotel record not found for this booking.');
  const settings = settingsService.getAll();

  const body = `
    <p class="section-title">Customer</p>
    ${kv([['Guest Name', booking.customer_name], ['Phone', booking.customer_phone], ['Booking #', booking.booking_code]])}
    ${hotelGuestsHtml(db, hotel, booking)}
    <p class="section-title">Hotel Details</p>
    ${kv([
      ['Hotel Name', hotel.hotel_name], ['City / Country', [hotel.city, hotel.country].filter(Boolean).join(', ')],
      ['Address', hotel.address], ['Confirmation Number', hotel.confirmation_number || hotel.booking_reference]
    ])}
    <p class="section-title">Stay Details</p>
    ${kv([
      ['Check-in', hotel.check_in], ['Check-out', hotel.check_out], ['Nights', hotel.number_of_nights],
      ['Room Type', hotel.room_type], ['Room Number', hotel.room_number], ['Bed Type', hotel.bed_type],
      ['Meal Plan', hotel.meal_plan], ['Number of Rooms', hotel.number_of_rooms], ['Number of Guests', hotel.number_of_guests]
    ])}
    ${hotel.notes ? `<p class="section-title">Special Instructions</p><p>${escapeHtml(hotel.notes)}</p>` : ''}`;

  return {
    html: shell('Hotel Voucher', agencyBlockHtml(settings), body, 'Please present this voucher at check-in. Rates and payment are settled directly with the agency, not the hotel.', 'en', ['Issued by']),
    suggestedName: `Hotel-Voucher-${booking.booking_code}-${(hotel.hotel_name || 'hotel').replace(/[^\w-]+/g, '-')}.pdf`
  };
}

/** Builds the printable HTML for one transport row on a booking. */
function buildTransportVoucherHtml(bookingId, transportId) {
  const db = getDb();
  const booking = requireBooking(db, bookingId);
  const t = db.prepare('SELECT * FROM transportation WHERE id = ? AND booking_id = ?').get(transportId, bookingId);
  if (!t) throw new Error('Transport record not found for this booking.');
  const settings = settingsService.getAll();

  const body = `
    <p class="section-title">Customer</p>
    ${kv([['Guest Name', booking.customer_name], ['Phone', booking.customer_phone], ['Booking #', booking.booking_code]])}
    ${otherTravellersHtml(db, bookingId)}
    <p class="section-title">Transport Details</p>
    ${kv([
      ['Service Type', t.transport_type], ['Vehicle', t.vehicle], ['Vehicle Number', t.vehicle_number],
      ['Driver', t.driver], ['Driver Phone', t.driver_phone]
    ])}
    <p class="section-title">Pickup / Drop</p>
    ${kv([
      ['Pickup Location', t.pickup_location], ['Drop Location', t.drop_location],
      ['Pickup Date', t.pickup_date], ['Pickup Time', t.pickup_time]
    ])}
    ${t.notes ? `<p class="section-title">Special Instructions</p><p>${escapeHtml(t.notes)}</p>` : ''}`;

  return {
    html: shell('Transport Voucher', agencyBlockHtml(settings), body, 'Please present this voucher to the driver/transport company on arrival.', 'en', ['Issued by']),
    suggestedName: `Transport-Voucher-${booking.booking_code}.pdf`
  };
}

/** Which hotels/transport rows on this booking can have a voucher generated. */
function availableVouchers(bookingId) {
  const db = getDb();
  requireBooking(db, bookingId);
  const hotels = db.prepare(`SELECT id, hotel_name, check_in, check_out FROM hotels WHERE booking_id = ? AND COALESCE(status,'')<>'Cancelled' ORDER BY check_in`).all(bookingId);
  const transportRows = db.prepare(`SELECT id, pickup_location, drop_location, pickup_date FROM transportation WHERE booking_id = ? AND COALESCE(status,'')<>'Cancelled' ORDER BY pickup_date`).all(bookingId);
  const visas = db.prepare(`SELECT va.id, va.country, va.visa_type, va.status, COALESCE(t.full_name, c.full_name) AS holder FROM visa_applications va JOIN customers c ON c.id = va.customer_id LEFT JOIN travellers t ON t.id = va.traveller_id WHERE va.booking_id = ? AND COALESCE(va.status,'')<>'Cancelled' ORDER BY va.id`).all(bookingId);
  const flights = db.prepare(`SELECT id, airline, flight_number, pnr, departure_airport, arrival_airport, departure_date FROM flights WHERE booking_id = ? AND COALESCE(status,'')<>'Cancelled' ORDER BY departure_date, id`).all(bookingId);
  const services = db.prepare(`SELECT id, service_type, description, service_date FROM other_services WHERE booking_id = ? AND COALESCE(status,'')<>'Cancelled' ORDER BY service_date, id`).all(bookingId);
  return { hotels, transport: transportRows, visas, flights, services };
}

module.exports = { buildHotelVoucherHtml, buildTransportVoucherHtml, availableVouchers, money, shell, kv, agencyBlockHtml };
