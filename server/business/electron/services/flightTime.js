/**
 * Airport time zones and flight-duration arithmetic (Travel Operations: flights redesign).
 *
 * A leg is entered in LOCAL time at each airport (as printed on a ticket), so its duration is
 *   (arrival local - arrival UTC offset) - (departure local - departure UTC offset).
 * Offsets are known for the airports offered in the Flights form. Anything else returns null and the user types the
 * duration by hand (the form says so). London and New York change with daylight saving, so they are worked out per date.
 *
 * src/utils/airports.js carries the same table for the form; a test keeps the two in step.
 */

// code -> [city, standard UTC offset in hours, rule]. rule: 'eu' (UK/EU summer time), 'us' (US daylight time) or ''.
const AIRPORT_TZ = {
  LHE: ['Lahore', 5, ''], ISB: ['Islamabad', 5, ''], KHI: ['Karachi', 5, ''], PEW: ['Peshawar', 5, ''],
  MUX: ['Multan', 5, ''], SKT: ['Sialkot', 5, ''], FSD: ['Faisalabad', 5, ''],
  DOH: ['Doha', 3, ''], DXB: ['Dubai', 4, ''], SHJ: ['Sharjah', 4, ''], AUH: ['Abu Dhabi', 4, ''],
  JED: ['Jeddah', 3, ''], MED: ['Madinah', 3, ''], RUH: ['Riyadh', 3, ''], DMM: ['Dammam', 3, ''],
  IST: ['Istanbul', 3, ''], KUL: ['Kuala Lumpur', 8, ''], BKK: ['Bangkok', 7, ''],
  LHR: ['London', 0, 'eu'], JFK: ['New York', -5, 'us']
};

/** "LHE", "Lahore (LHE)", "LHE - Lahore" -> "LHE". Free text that is not a known airport is returned upper-cased as typed. */
function airportCode(raw) {
  const text = String(raw || '').trim();
  if (!text) return '';
  const paren = text.match(/\(([A-Za-z]{3,4})\)/);
  if (paren) return paren[1].toUpperCase();
  const lead = text.match(/^([A-Za-z]{3})(?:\s*[-–:]\s*.+|\s+.+)?$/);
  if (lead && AIRPORT_TZ[lead[1].toUpperCase()]) return lead[1].toUpperCase();
  if (/^[A-Za-z]{3,4}$/.test(text)) return text.toUpperCase();
  return text.toUpperCase();
}

function lastSundayUtc(year, monthIndex) {
  const d = new Date(Date.UTC(year, monthIndex + 1, 0));
  d.setUTCDate(d.getUTCDate() - d.getUTCDay());
  return d;
}
function nthSundayUtc(year, monthIndex, n) {
  const d = new Date(Date.UTC(year, monthIndex, 1));
  d.setUTCDate(1 + ((7 - d.getUTCDay()) % 7) + (n - 1) * 7);
  return d;
}

/** UTC offset (hours) at an airport on a calendar date, or null when the airport is not in the table. */
function utcOffsetHours(raw, isoDate) {
  const code = airportCode(raw);
  const row = AIRPORT_TZ[code];
  if (!row) return null;
  const [, std, rule] = row;
  if (!rule) return std;
  const day = new Date(`${String(isoDate || '').slice(0, 10)}T12:00:00Z`);
  if (Number.isNaN(day.getTime())) return std;
  const y = day.getUTCFullYear();
  if (rule === 'eu') {
    return day >= lastSundayUtc(y, 2) && day < lastSundayUtc(y, 9) ? std + 1 : std;
  }
  if (rule === 'us') {
    return day >= nthSundayUtc(y, 2, 2) && day < nthSundayUtc(y, 10, 1) ? std + 1 : std;
  }
  return std;
}

function toUtcMs(date, time, offsetHours) {
  if (!date || !time) return null;
  const t = String(time).slice(0, 5);
  const ms = Date.parse(`${String(date).slice(0, 10)}T${t}:00Z`);
  if (Number.isNaN(ms)) return null;
  return ms - offsetHours * 3600000;
}

function flightInstant(leg, side) {
  const date = leg[side+'_date'], time = leg[side+'_time'];
  const offset = utcOffsetHours(leg[side+'_airport'], date);
  return offset == null ? null : toUtcMs(date, time, offset);
}

/**
 * Whole minutes between take-off and landing, or null when it cannot be worked out reliably (airport not in the table,
 * a date/time missing, or the answer is not a sensible flight length). Never guesses.
 */
function durationMinutes({ departure_airport, arrival_airport, departure_date, departure_time, arrival_date, arrival_time }) {
  const o1 = utcOffsetHours(departure_airport, departure_date);
  const o2 = utcOffsetHours(arrival_airport, arrival_date || departure_date);
  if (o1 === null || o2 === null) return null;
  const a = toUtcMs(departure_date, departure_time, o1);
  const b = toUtcMs(arrival_date || departure_date, arrival_time, o2);
  if (a === null || b === null) return null;
  const mins = Math.round((b - a) / 60000);
  if (mins <= 0 || mins > 30 * 60) return null;
  return mins;
}

function formatDuration(mins) {
  if (mins === null || mins === undefined || mins === '' || Number.isNaN(Number(mins))) return '';
  const m = Math.max(0, Math.round(Number(mins)));
  return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, '0')}m`;
}

module.exports = { flightInstant, AIRPORT_TZ, airportCode, utcOffsetHours, durationMinutes, formatDuration };
