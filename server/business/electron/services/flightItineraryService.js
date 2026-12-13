const settingsService = require('./settingsService');
const { escapeHtml, buildLogoHtml } = require('./templateEngine');
const flightService = require('./flightService');
const ft = require('./flightTime');

// "Print boarding itinerary": a customer-facing, branded A4 document for one flight or a whole trip (round trip / multi-city)
// with each passenger's own ticket, seat and baggage. Deliberately shows NO cost, supplier or profit - it is handed to the traveller.
// Like vouchers, it is its own simple document and prints through the generic pdfService.

const dash = (v) => (v === undefined || v === null || String(v).trim() === '' ? '—' : String(v));

function fmtDay(iso) {
  if (!iso) return '—';
  const d = new Date(`${String(iso).slice(0, 10)}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) return String(iso);
  return d.toLocaleDateString('en-GB', { weekday: 'short', day: '2-digit', month: 'short', year: 'numeric', timeZone: 'UTC' });
}

function legHtml(leg) {
  const from = ft.airportCode(leg.departure_airport) || '—';
  const to = ft.airportCode(leg.arrival_airport) || '—';
  const label = leg.leg_type === 'Return' ? 'Return flight' : leg.leg_type === 'Connecting' ? `Flight ${leg.leg_order || ''}`.trim() : 'Outbound flight';
  const city = (code) => (ft.AIRPORT_TZ[code] ? ft.AIRPORT_TZ[code][0] : '');
  const stops = leg.stops && leg.stops !== 'Direct' ? `${leg.stops}${leg.layover_airport ? ` via ${leg.layover_airport}` : ''}${leg.layover_duration ? ` (${leg.layover_duration})` : ''}` : leg.stops || 'Direct';
  return `
  <div class="leg ${leg.leg_type === 'Return' ? 'ret' : ''}">
    <div class="leg-top"><span class="tag">${escapeHtml(label)}</span><span class="fn">${escapeHtml(dash(leg.airline))} · ${escapeHtml(dash(leg.flight_number))}</span><span class="st">${escapeHtml(dash(leg.status))}</span></div>
    <div class="route">
      <div class="end"><div class="code">${escapeHtml(from)}</div><div class="city">${escapeHtml(city(from))}</div><div class="time">${escapeHtml(dash(leg.departure_time))}</div><div class="day">${escapeHtml(fmtDay(leg.departure_date))}</div><div class="term">${leg.departure_terminal ? `Terminal ${escapeHtml(leg.departure_terminal)}` : ''}</div></div>
      <div class="mid"><div class="dots"></div><div class="dur">${escapeHtml(ft.formatDuration(leg.duration_minutes) || '')}</div><div class="stp">${escapeHtml(stops)}</div></div>
      <div class="end r"><div class="code">${escapeHtml(to)}</div><div class="city">${escapeHtml(city(to))}</div><div class="time">${escapeHtml(dash(leg.arrival_time))}</div><div class="day">${escapeHtml(fmtDay(leg.arrival_date || leg.departure_date))}</div><div class="term">${leg.arrival_terminal ? `Terminal ${escapeHtml(leg.arrival_terminal)}` : ''}</div></div>
    </div>
    <div class="facts">
      <span><b>Class</b> ${escapeHtml(dash(leg.class))}</span><span><b>PNR</b> ${escapeHtml(dash(leg.pnr))}</span>
      <span><b>Airline ref.</b> ${escapeHtml(dash(leg.booking_reference))}</span><span><b>Baggage</b> ${escapeHtml(dash(leg.baggage))}</span>
      <span><b>Meal</b> ${escapeHtml(dash(leg.meal))}</span><span><b>Aircraft</b> ${escapeHtml(dash(leg.aircraft_type))}</span>
    </div>
  </div>`;
}

function passengersHtml(legs) {
  return legs.map((leg) => {
    const rows = (leg.members || []).filter((m) => m.on_flight);
    const head = `<p class="section-title">Passengers — ${escapeHtml(ft.airportCode(leg.departure_airport) || '')} → ${escapeHtml(ft.airportCode(leg.arrival_airport) || '')} (${escapeHtml(dash(leg.flight_number))})</p>`;
    if (!rows.length) return `${head}<p class="muted">No passengers recorded on this flight yet.</p>`;
    return `${head}<table class="pax"><thead><tr><th>#</th><th>Passenger</th><th>Type</th><th>Passport</th><th>Ticket No.</th><th>Seat</th><th>Baggage</th><th>Meal</th></tr></thead><tbody>${rows.map((m, i) =>
      `<tr><td>${i + 1}</td><td>${escapeHtml(m.name)}${m.is_lead ? ' <i>(lead)</i>' : ''}</td><td>${escapeHtml(dash(m.passenger_type))}</td><td>${escapeHtml(dash(m.passport_number))}</td><td>${escapeHtml(dash(m.ticket_number || m.e_ticket))}</td><td>${escapeHtml(dash(m.seat))}</td><td>${escapeHtml(dash(m.baggage))}</td><td>${escapeHtml(dash(m.meal))}</td></tr>`).join('')}</tbody></table>`;
  }).join('');
}

function buildItineraryHtml(flightId) {
  const detail = flightService.getDetail(flightId);
  const legs = detail.legs.map((l) => ({ ...l, members: l.id === detail.id ? detail.members : flightService.members.list(l.id).members }));
  const settings = settingsService.getAll();
  const first = legs[0];
  const route = legs.length === 2 && legs[0].trip_type === 'Round Trip'
    ? `${ft.airportCode(first.departure_airport)} ⇄ ${ft.airportCode(first.arrival_airport)}`
    : legs.map((l) => ft.airportCode(l.departure_airport)).concat(ft.airportCode(legs[legs.length - 1].arrival_airport)).filter(Boolean).join(' → ');
  const agency = `${buildLogoHtml(settings)}<p class="agency-name">${escapeHtml(settings.agency_name || 'Travel Agency')}</p>
    ${settings.agency_address ? `<p class="agency-line">${escapeHtml(settings.agency_address)}</p>` : ''}${settings.agency_phone ? `<p class="agency-line">Tel: ${escapeHtml(settings.agency_phone)}</p>` : ''}${settings.agency_email ? `<p class="agency-line">${escapeHtml(settings.agency_email)}</p>` : ''}`;
  const html = `<!DOCTYPE html><html><head><meta charset="utf-8" /><title>Flight Itinerary</title>
<style>
  @page { size: A4; margin: 16mm 14mm; }
  * { box-sizing: border-box; } body { font-family: 'Segoe UI', Arial, sans-serif; color: #1b1d3a; margin: 0; font-size: 12.5px; }
  .hdr { display: flex; justify-content: space-between; border-bottom: 3px solid #5b5bd6; padding-bottom: 12px; margin-bottom: 14px; }
  .agency-name { font-size: 19px; font-weight: 700; color: #3b3b9c; margin: 0 0 3px; } .agency-line { font-size: 11px; color: #666b8a; margin: 1px 0; }
  .badge { text-align: right; } .badge h1 { font-size: 21px; margin: 0; color: #5b5bd6; letter-spacing: 1px; } .badge div { font-size: 11px; color: #666b8a; margin-top: 4px; }
  .section-title { font-size: 12px; font-weight: 700; color: #5b5bd6; text-transform: uppercase; letter-spacing: .4px; margin: 18px 0 6px; }
  .muted { color: #9aa0ba; } table.kv { width: 100%; border-collapse: collapse; } table.kv td { padding: 5px 9px; border: 1px solid #e8eaf3; } table.kv td.l { width: 26%; background: #f4f5fb; font-weight: 600; }
  .leg { border: 1.5px solid #d9daf7; border-radius: 14px; padding: 12px 16px; margin: 10px 0; page-break-inside: avoid; background: #fbfbff; }
  .leg.ret { border-color: #f6c9bf; background: #fffaf8; }
  .leg-top { display: flex; align-items: center; gap: 10px; margin-bottom: 8px; } .tag { background: #eeeffc; color: #4545b8; border-radius: 999px; padding: 2px 10px; font-weight: 700; font-size: 11px; }
  .leg.ret .tag { background: #feefeb; color: #d4553f; } .fn { font-weight: 700; } .st { margin-left: auto; font-size: 11px; font-weight: 700; color: #22a06b; }
  .route { display: flex; align-items: center; gap: 12px; } .end { width: 32%; } .end.r { text-align: right; }
  .code { font-size: 28px; font-weight: 800; letter-spacing: 1px; } .city { color: #666b8a; font-size: 11.5px; } .time { font-size: 18px; font-weight: 700; margin-top: 4px; } .day, .term { font-size: 11px; color: #666b8a; }
  .mid { flex: 1; text-align: center; } .dots { border-top: 2px dashed #9aa0ba; margin: 10px 8px 6px; } .dur { font-weight: 700; } .stp { font-size: 11px; color: #666b8a; }
  .facts { display: flex; flex-wrap: wrap; gap: 4px 18px; margin-top: 10px; padding-top: 8px; border-top: 1.5px dashed #d9daf7; font-size: 11.5px; } .facts b { color: #666b8a; margin-right: 4px; }
  table.pax { width: 100%; border-collapse: collapse; font-size: 11.5px; } table.pax th { background: #eeeffc; text-align: left; padding: 5px 7px; border: 1px solid #e8eaf3; } table.pax td { padding: 5px 7px; border: 1px solid #e8eaf3; }
  .notice { margin-top: 18px; padding: 9px 13px; background: #fef4df; border: 1px solid #f1d9a4; border-radius: 6px; font-size: 11.5px; color: #6b4f16; }
  .footer { margin-top: 22px; font-size: 10.5px; color: #9aa0ba; border-top: 1px solid #e8eaf3; padding-top: 8px; }
</style></head><body>
  <div class="hdr"><div>${agency}</div><div class="badge"><h1>FLIGHT ITINERARY</h1><div>${escapeHtml(route)}</div><div>${escapeHtml(detail.booking_code || '')}</div></div></div>
  <p class="section-title">Booking</p>
  <table class="kv"><tr><td class="l">Booked for</td><td>${escapeHtml(dash(detail.customer_name))}</td><td class="l">Booking #</td><td>${escapeHtml(dash(detail.booking_code))}</td></tr>
  <tr><td class="l">Passengers</td><td>${escapeHtml(dash(detail.number_of_passengers))}</td><td class="l">Trip</td><td>${escapeHtml(dash(first.trip_type || 'One Way'))}</td></tr></table>
  <p class="section-title">Flights</p>${legs.map(legHtml).join('')}
  ${passengersHtml(legs)}
  <div class="notice">Please be at the airport at least 3 hours before an international departure. Carry your passport and visa (where required). Times are local to each airport.</div>
  <div class="footer">Generated on ${new Date().toISOString().slice(0, 10)} - this itinerary is not a financial invoice.</div>
</body></html>`;
  return { html, suggestedName: `Flight-Itinerary-${detail.booking_code || `F${detail.id}`}-${route.replace(/[^\w]+/g, '-')}.pdf` };
}

module.exports = { buildItineraryHtml };
