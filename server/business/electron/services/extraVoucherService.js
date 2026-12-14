const { getDb } = require('../../src/database/db');
const settingsService = require('./settingsService');
const { escapeHtml } = require('./templateEngine');
const { shell, kv, agencyBlockHtml } = require('./voucherService');

/**
 * Printable vouchers for a visa application, a flight (itinerary / ticket confirmation) and any other service
 * (ziyarat, guide, excursion, meals ...). Same layout and agency header as the hotel and transport vouchers.
 */
const safeName = (s) => String(s || 'Voucher').replace(/[^\w]+/g, '_');
const day = (d) => (d ? String(d).slice(0, 10) : null);
const present = (rows) => rows.filter(([, v]) => v !== null && v !== undefined && v !== '');

function buildVisaVoucherHtml(visaId) {
  const db = getDb();
  const v = db.prepare(
    `SELECT va.*, c.full_name AS customer_name, c.phone AS customer_phone, t.full_name AS traveller_name, b.booking_code
       FROM visa_applications va JOIN customers c ON c.id = va.customer_id
       LEFT JOIN travellers t ON t.id = va.traveller_id LEFT JOIN bookings b ON b.id = va.booking_id WHERE va.id = ?`
  ).get(visaId);
  if (!v) throw new Error('Visa application not found.');
  const settings = settingsService.getAll();
  const approved = v.status === 'Approved';
  const body = `
    <p class="section-title">Applicant</p>
    ${kv(present([['Name', v.traveller_name || v.customer_name], ['Phone', v.customer_phone], ['Passport No.', v.passport_number], ['Booking #', v.booking_code]]))}
    <p class="section-title">Visa Details</p>
    ${kv(present([['Country', v.country], ['Visa Type', v.visa_type], ['Status', v.status], ['Application No.', v.application_number], ['Visa No.', v.visa_number],
      ['Applied On', day(v.application_date)], ['Submitted On', day(v.submission_date)], ['Approved On', day(v.approval_date)], ['Expires On', day(v.expiry_date)], ['Rejection reason', v.rejection_reason]]))}
    ${approved ? '' : `<p style="margin-top:14px;font-size:12px"><strong>Note:</strong> this is a status slip, not a visa. The visa has not been approved (status: ${escapeHtml(v.status)}).</p>`}
    ${v.notes ? `<p class="section-title">Notes</p><p>${escapeHtml(v.notes)}</p>` : ''}`;
  return { html: shell('Visa Voucher', agencyBlockHtml(settings), body, 'Please keep this slip with your passport. It does not replace the visa itself.', 'en', ['Issued by']), suggestedName: `Visa-${safeName(v.traveller_name || v.customer_name)}-${v.id}.pdf` };
}

function buildFlightVoucherHtml(flightId) {
  const db = getDb();
  const f = db.prepare('SELECT f.*, b.booking_code, c.full_name AS customer_name, c.phone AS customer_phone FROM flights f LEFT JOIN bookings b ON b.id = f.booking_id LEFT JOIN customers c ON c.id = b.customer_id WHERE f.id = ?').get(flightId);
  if (!f) throw new Error('Flight not found.');
  const settings = settingsService.getAll();
  // Passengers: per-passenger tickets when they exist, otherwise the flight's passenger list, otherwise the booking's customer.
  let pax = db.prepare("SELECT passenger_name AS name, ticket_no, status, baggage FROM tickets WHERE flight_id = ? AND status NOT IN ('Void', 'Refunded', 'Reissued') ORDER BY id").all(flightId);
  if (pax.length === 0) {
    pax = db.prepare('SELECT t.full_name AS name, NULL AS ticket_no, NULL AS status, NULL AS baggage FROM flight_travellers ft JOIN travellers t ON t.id = ft.traveller_id WHERE ft.flight_id = ?').all(flightId);
    const leads = db.prepare('SELECT c.full_name AS name FROM flight_passengers fp JOIN customers c ON c.id = fp.customer_id WHERE fp.flight_id = ?').all(flightId);
    pax = [...leads.map((l) => ({ ...l, ticket_no: null, status: null, baggage: null })), ...pax];
  }
  if (pax.length === 0 && f.customer_name) pax = [{ name: f.customer_name, ticket_no: f.ticket_number, status: null, baggage: null }];
  const rows = pax.map((p, i) => `<tr><td>${i + 1}</td><td>${escapeHtml(p.name)}</td><td>${escapeHtml(p.ticket_no || '—')}</td><td>${escapeHtml(p.baggage || '—')}</td></tr>`).join('');
  const body = `
    <p class="section-title">Flight</p>
    ${kv(present([['Airline', f.airline], ['Flight No.', f.flight_number], ['PNR', f.pnr], ['Class', f.class], ['Status', f.status],
      ['From', f.departure_airport], ['To', f.arrival_airport], ['Departure', [day(f.departure_date), f.departure_time].filter(Boolean).join(' ')],
      ['Arrival', [day(f.arrival_date), f.arrival_time].filter(Boolean).join(' ')], ['Booking #', f.booking_code]]))}
    <p class="section-title">Passengers</p>
    <table style="width:100%;border-collapse:collapse;font-size:12px" border="1" cellpadding="5">
      <thead><tr style="background:#eef2f8"><th>#</th><th>Name</th><th>Ticket No.</th><th>Baggage</th></tr></thead>
      <tbody>${rows || '<tr><td colspan="4">No passengers recorded.</td></tr>'}</tbody></table>
    ${f.notes ? `<p class="section-title">Notes</p><p>${escapeHtml(f.notes)}</p>` : ''}`;
  return { html: shell('Flight Voucher', agencyBlockHtml(settings), body, 'Please reach the airport at least 3 hours before departure and carry your passport.', 'en', ['Issued by']), suggestedName: `Flight-${safeName(f.pnr || f.flight_number || f.id)}.pdf` };
}

function buildServiceVoucherHtml(serviceId) {
  const db = getDb();
  const s = db.prepare(
    `SELECT o.*, c.full_name AS customer_name, c.phone AS customer_phone, b.booking_code, t.full_name AS traveller_name, sp.name AS supplier_name
       FROM other_services o LEFT JOIN customers c ON c.id = COALESCE(o.customer_id, (SELECT customer_id FROM bookings WHERE id = o.booking_id))
       LEFT JOIN bookings b ON b.id = o.booking_id LEFT JOIN travellers t ON t.id = o.traveller_id LEFT JOIN suppliers sp ON sp.id = o.supplier_id WHERE o.id = ?`
  ).get(serviceId);
  if (!s) throw new Error('Service not found.');
  const settings = settingsService.getAll();
  const body = `
    <p class="section-title">Guest</p>
    ${kv(present([['Guest Name', s.traveller_name || s.customer_name], ['Phone', s.customer_phone], ['Booking #', s.booking_code]]))}
    <p class="section-title">${escapeHtml(s.service_type)} Details</p>
    ${kv(present([['Service', s.service_type], ['Description', s.description], ['Date', day(s.service_date)], ['Provider', s.supplier_name], ['Status', s.status]]))}
    ${s.notes ? `<p class="section-title">Special Instructions</p><p>${escapeHtml(s.notes)}</p>` : ''}`;
  return { html: shell(`${s.service_type} Voucher`, agencyBlockHtml(settings), body, 'Please present this voucher to the service provider.', 'en', ['Issued by']), suggestedName: `${safeName(s.service_type)}-Voucher-${s.id}.pdf` };
}

module.exports = { buildVisaVoucherHtml, buildFlightVoucherHtml, buildServiceVoucherHtml };
