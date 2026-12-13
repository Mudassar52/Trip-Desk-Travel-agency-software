// Quotation -> Booking: carries everything the quotation already knows into the booking's own service tables
// (hotels, transportation, other_services = Ziyarat, visa_applications, flights), so staff do not type it twice.
//
// Anything the quotation does NOT know (supplier, PNR, confirmation numbers, vehicle number, driver ...) is left blank
// for the operations team to fill in later from the booking.
//
// When the quotation was built on a saved Package, bookingService.create() has already created the package's component
// rows (with their supplier / cost). The quotation's more specific facts are then written ONTO those rows instead of
// being added as duplicates.

const hotelService = require('./hotelService');
const flightService = require('./flightService');
const visaService = require('./visaService');
const transportationService = require('./transportationService');
const otherServiceService = require('./otherServiceService');

const num = (v) => { const x = Number(v); return Number.isFinite(x) ? x : 0; };
const r2 = (n) => Math.round((num(n) + Number.EPSILON) * 100) / 100;
const text = (v) => (v === undefined || v === null ? '' : String(v).trim());

const addDays = (iso, n) => {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso || '');
  if (!m) return '';
  return new Date(Date.UTC(+m[1], +m[2] - 1, +m[3] + n)).toISOString().slice(0, 10);
};
const nightsBetween = (a, b) => {
  const x = Date.parse(a); const y = Date.parse(b);
  return Number.isFinite(x) && Number.isFinite(y) && y > x ? Math.round((y - x) / 86400000) : 0;
};

const isMakkah = (s) => /makk?ah|mecca/i.test(s || '');
const isMadinah = (s) => /madin?ah|medina/i.test(s || '');
const sameCity = (a, b) => (isMakkah(a) && isMakkah(b)) || (isMadinah(a) && isMadinah(b)) || (!!text(a) && text(a).toLowerCase() === text(b).toLowerCase());

/**
 * Reads the stored quotation rows back into what the form showed: hotels, included-services text, the package link and
 * the per-traveller price rows, plus any ordinary priced service rows.
 */
function readQuotation(quotation) {
  const hotels = []; const info = {}; const pax = []; const rows = [];
  let packageId = null; let cursor = quotation.travel_date_from || '';
  for (const it of quotation.items || []) {
    const d = it.details || {};
    ['transport_type', 'transport_route', 'ziyarat', 'visa_details'].forEach((k) => { if (text(d[k]) && !info[k]) info[k] = text(d[k]); });

    // Old-style Umrah rows carried the Makkah / Madinah hotel inside one row.
    for (const city of ['Makkah', 'Madinah']) {
      const key = city.toLowerCase();
      if (!text(d[`${key}_hotel`])) continue;
      const n = num(d[`${key}_nights`]);
      const inD = d[`${key}_checkin`] || cursor;
      const outD = d[`${key}_checkout`] || (inD && n ? addDays(inD, n) : '');
      if (outD) cursor = outD;
      hotels.push({ city, name: text(d[`${key}_hotel`]), check_in: inD || '', check_out: outD || '', room_type: text(d.room_type), rooms: num(d.rooms) || 1, meal_plan: text(d.meal_plan), distance: text(d[`${key}_distance`]) });
    }

    if (it.category === 'Hotel' && !(num(it.unit_price) > 0)) {
      hotels.push({ city: text(d.city), name: text(it.name), check_in: d.check_in || it.service_date || '', check_out: d.check_out || '', room_type: text(d.room_type), rooms: num(d.rooms) || num(it.quantity) || 1, meal_plan: text(d.meal_plan), distance: text(d.distance) });
      continue;
    }
    if (d.pax_type) {
      if (d.package_id && !packageId) packageId = Number(d.package_id) || null;
      pax.push({ category: it.category, name: it.name, sell: num(it.line_total), cost: r2(num(it.quantity) * num(it.cost_price)) });
      continue;
    }
    rows.push(it);
  }
  return { hotels, info, pax, rows, packageId };
}

/** The package the quotation was built on, but only if it still exists and may be used for this booking type. */
function usablePackageId(packageId, bookingType) {
  if (!packageId) return null;
  try {
    const pkg = require('./packageService').getForBooking(packageId);
    if (!pkg) return null;
    return pkg.package_type === bookingType || pkg.package_type === 'Custom' ? pkg.id : null;
  } catch (_) { return null; }
}

function autoRows(db, table, bookingId) {
  return db.prepare(
    `SELECT t.*, pc.component_type AS component_type FROM ${table} t
     LEFT JOIN package_components pc ON pc.id = t.package_component_id
     WHERE t.booking_id = ? AND t.package_component_id IS NOT NULL ORDER BY t.id`
  ).all(bookingId);
}

function carryHotels(db, bookingId, quotation, hotels, counts) {
  const free = autoRows(db, 'hotels', bookingId);
  const written = [];
  for (const h of hotels) {
    if (!text(h.name)) continue;
    const nights = nightsBetween(h.check_in, h.check_out);
    const extra = h.distance ? `Distance: ${h.distance}` : '';
    const payload = {
      hotel_name: h.name, city: h.city || null, country: quotation.destination || null,
      check_in: h.check_in || null, check_out: h.check_out || null, room_type: h.room_type || null,
      number_of_rooms: num(h.rooms) || 1, number_of_nights: nights || null, meal_plan: h.meal_plan || null
    };
    // Package rows are matched by city (Makkah Hotel <-> Makkah); a generic "Hotel" component takes any city.
    let at = free.findIndex((r) => sameCity(r.component_type, h.city) && (isMakkah(h.city) || isMadinah(h.city)));
    if (at < 0) at = free.findIndex((r) => /^(hotels?|other hotels)$/i.test(text(r.component_type)));
    if (at >= 0) {
      const row = free.splice(at, 1)[0];
      const notes = [row.notes, extra].filter(Boolean).join(' | ');
      hotelService.update(row.id, { ...payload, notes: notes || null });
      written.push(row.id);
    } else {
      written.push(hotelService.create({ ...payload, booking_id: bookingId, notes: extra || null }).id);
    }
    counts.hotels += 1;
  }
  return written;
}

function splitRoute(route) {
  const m = /^(.*?)\s+(?:to|->|→|-)\s+(.+)$/i.exec(route);
  return m ? { pickup: m[1].trim(), drop: m[2].trim() } : { pickup: route, drop: '' };
}

function carryTransport(db, bookingId, quotation, info, counts) {
  if (!text(info.transport_type) && !text(info.transport_route)) return;
  const { pickup, drop } = splitRoute(text(info.transport_route));
  const payload = {
    transport_type: text(info.transport_type) || null, vehicle: text(info.transport_type) || null,
    pickup_location: pickup || text(info.transport_type) || 'To be confirmed', drop_location: drop || null,
    pickup_date: quotation.travel_date_from || null
  };
  const row = autoRows(db, 'transportation', bookingId).find((r) => !text(r.transport_type));
  if (row) transportationService.update(row.id, { ...payload, notes: row.notes || null });
  else transportationService.create({ ...payload, booking_id: bookingId, status: 'Scheduled' });
  counts.transport += 1;
}

function carryZiyarat(db, bookingId, quotation, info, counts) {
  if (!text(info.ziyarat)) return;
  const row = autoRows(db, 'other_services', bookingId).find((r) => /ziyarat/i.test(text(r.service_type)));
  if (row) {
    const was = text(row.description);
    otherServiceService.update(row.id, { service_type: row.service_type, description: info.ziyarat, notes: was && was !== info.ziyarat ? was : row.notes || null });
  } else {
    otherServiceService.create({ booking_id: bookingId, customer_id: quotation.customer_id, service_type: 'Ziyarat', description: info.ziyarat, service_date: quotation.travel_date_from || null, status: 'Pending', currency: quotation.currency });
  }
  counts.ziyarat += 1;
}

function carryVisa(db, bookingId, quotation, info, sell, cost, counts) {
  if (!text(info.visa_details) && !sell) return;
  const payload = {
    country: quotation.destination || 'To be confirmed', visa_type: quotation.quotation_type === 'Visa' ? 'Visa' : quotation.quotation_type,
    notes: text(info.visa_details) || null
  };
  const row = autoRows(db, 'visa_applications', bookingId)[0];
  if (row) visaService.update(row.id, { customer_id: row.customer_id || quotation.customer_id, ...payload, ...(sell ? { selling_price: sell, cost } : {}) });
  else visaService.create({ ...payload, customer_id: quotation.customer_id, booking_id: bookingId, status: 'Documents Pending', ...(sell ? { selling_price: sell, cost } : {}) });
  counts.visa += 1;
}

function carryFlights(db, bookingId, quotation, flow, sell, cost, counts) {
  if (!flow.flights) return;
  const images = db.prepare('SELECT COUNT(*) AS c FROM quotation_images WHERE quotation_id = ?').get(quotation.id).c;
  const flightRows = (quotation.items || []).filter((it) => it.category === 'Flight' && !(it.details || {}).pax_type);
  if (!images && quotation.quotation_type !== 'Flight' && !flightRows.length) return;

  const note = `From quotation ${quotation.quotation_number}${images ? ' (itinerary screenshots are on the quotation)' : ''}`;
  const out = { departure_airport: quotation.departure_city || null, arrival_airport: quotation.destination || null, departure_date: quotation.travel_date_from || null, class: quotation.travel_class || null };
  const back = { departure_airport: quotation.destination || null, arrival_airport: quotation.departure_city || null, departure_date: quotation.travel_date_to || null, class: quotation.travel_class || null };

  const auto = autoRows(db, 'flights', bookingId);
  if (auto.length) {
    // The package already made the flight rows: fill in what the quotation knows (outbound first, then return).
    if (auto[0]) flightService.update(auto[0].id, { flight_number: auto[0].flight_number || 'TBA', ...out, notes: [auto[0].notes, note].filter(Boolean).join(' | ') });
    if (auto[1] && quotation.travel_date_to) flightService.update(auto[1].id, { flight_number: auto[1].flight_number || 'TBA', ...back });
    counts.flights += 1;
    return;
  }
  flightService.create({ ...out, booking_id: bookingId, flight_number: 'TBA', status: 'Pending', notes: note, ...(sell ? { selling_price: sell, cost } : {}) });
  counts.flights += 1;
  if (quotation.travel_date_to) {
    flightService.create({ ...back, booking_id: bookingId, flight_number: 'TBA', status: 'Pending', notes: `Return - ${note}` });
    counts.flights += 1;
  }
}

/** Ordinary priced rows (Hotel-only, Transport-only, Custom quotations and old extra charges) become service rows of their kind. */
function carryPricedRows(bookingId, quotation, rows, counts, hotelIds = []) {
  // A Hotel quotation has one hotel box and one price row for it: the price goes onto that hotel, not a second hotel.
  const unpriced = quotation.quotation_type === 'Hotel' ? [...hotelIds] : [];
  for (const it of rows) {
    const d = it.details || {};
    const sell = r2(it.line_total); const cost = r2(num(it.quantity) * num(it.cost_price));
    const money = { selling_price: sell, cost };
    const notes = text(it.description) || null;
    if (it.category === 'Hotel') {
      const byNight = /night/i.test(text(it.unit));
      const claim = unpriced.shift();
      if (claim) {
        hotelService.update(claim, { hotel_name: it.name, ...money, ...(notes ? { notes } : {}), number_of_rooms: byNight ? 1 : (num(it.quantity) || 1) });
        continue;
      }
      hotelService.create({ booking_id: bookingId, hotel_name: it.name, city: d.city || null, country: quotation.destination || null, check_in: d.check_in || it.service_date || null, check_out: d.check_out || null, room_type: d.room_type || null, number_of_rooms: byNight ? 1 : (num(it.quantity) || 1), number_of_nights: byNight ? num(it.quantity) : null, meal_plan: d.meal_plan || null, notes, ...money });
      counts.hotels += 1;
    } else if (it.category === 'Transport') {
      transportationService.create({ booking_id: bookingId, pickup_location: it.name, pickup_date: it.service_date || null, status: 'Scheduled', notes, ...money });
      counts.transport += 1;
    } else if (it.category === 'Visa') {
      visaService.create({ customer_id: quotation.customer_id, booking_id: bookingId, country: quotation.destination || 'To be confirmed', visa_type: it.name, status: 'Documents Pending', notes, ...money });
      counts.visa += 1;
    } else if (it.category === 'Flight') {
      flightService.create({ booking_id: bookingId, flight_number: it.name, departure_date: it.service_date || null, status: 'Pending', notes, ...money });
      counts.flights += 1;
    } else {
      otherServiceService.create({ booking_id: bookingId, customer_id: quotation.customer_id, service_type: 'Miscellaneous', description: [it.name, it.description].filter(Boolean).join(' - '), service_date: it.service_date || null, currency: quotation.currency, status: 'Pending', ...money });
      counts.other += 1;
    }
  }
}

module.exports = { readQuotation, usablePackageId, carryHotels, carryTransport, carryZiyarat, carryVisa, carryFlights, carryPricedRows };
