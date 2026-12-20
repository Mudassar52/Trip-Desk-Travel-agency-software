const settings = require('./emailSettingsService');

/**
 * Time zones for travel reminders (Email project). A flight's departure time is the wall-clock time at the DEPARTURE AIRPORT, a hotel's check-in
 * date is a date in the HOTEL's city. The ERP stores no time zone, so it is derived from the airport code / city name with the tables below.
 * When nothing matches, the agency's configured timezone (Email Settings, default Asia/Karachi) is used - the same behaviour as before.
 * The tables cover the usual Umrah / Hajj / tour routes; an unknown airport simply falls back, it never guesses.
 */
const AIRPORT_TZ = {
  // Pakistan
  ISB: 'Asia/Karachi', LHE: 'Asia/Karachi', KHI: 'Asia/Karachi', PEW: 'Asia/Karachi', MUX: 'Asia/Karachi', SKT: 'Asia/Karachi', LYP: 'Asia/Karachi', UET: 'Asia/Karachi', GIL: 'Asia/Karachi', SKZ: 'Asia/Karachi', RYK: 'Asia/Karachi', GWD: 'Asia/Karachi', TUK: 'Asia/Karachi',
  // Saudi Arabia
  JED: 'Asia/Riyadh', MED: 'Asia/Riyadh', RUH: 'Asia/Riyadh', DMM: 'Asia/Riyadh', TIF: 'Asia/Riyadh', YNB: 'Asia/Riyadh', AHB: 'Asia/Riyadh', TUU: 'Asia/Riyadh',
  // Gulf
  DXB: 'Asia/Dubai', DWC: 'Asia/Dubai', SHJ: 'Asia/Dubai', AUH: 'Asia/Dubai', RKT: 'Asia/Dubai', DOH: 'Asia/Qatar', KWI: 'Asia/Kuwait', BAH: 'Asia/Bahrain', MCT: 'Asia/Muscat', SLL: 'Asia/Muscat',
  // Middle East / Turkey / Egypt / Jordan
  IST: 'Europe/Istanbul', SAW: 'Europe/Istanbul', CAI: 'Africa/Cairo', AMM: 'Asia/Amman', BEY: 'Asia/Beirut', BGW: 'Asia/Baghdad', IKA: 'Asia/Tehran', MHD: 'Asia/Tehran',
  // UK / Europe
  LHR: 'Europe/London', LGW: 'Europe/London', MAN: 'Europe/London', BHX: 'Europe/London', STN: 'Europe/London', LTN: 'Europe/London', EDI: 'Europe/London', GLA: 'Europe/London', LBA: 'Europe/London',
  CDG: 'Europe/Paris', FRA: 'Europe/Berlin', AMS: 'Europe/Amsterdam', BRU: 'Europe/Brussels', MAD: 'Europe/Madrid', FCO: 'Europe/Rome', ZRH: 'Europe/Zurich', VIE: 'Europe/Vienna', OSL: 'Europe/Oslo', CPH: 'Europe/Copenhagen', ARN: 'Europe/Stockholm',
  // North America
  JFK: 'America/New_York', EWR: 'America/New_York', IAD: 'America/New_York', BOS: 'America/New_York', ORD: 'America/Chicago', IAH: 'America/Chicago', DFW: 'America/Chicago', LAX: 'America/Los_Angeles', SFO: 'America/Los_Angeles', YYZ: 'America/Toronto', YVR: 'America/Vancouver',
  // Asia / Pacific
  DEL: 'Asia/Kolkata', BOM: 'Asia/Kolkata', DAC: 'Asia/Dhaka', CMB: 'Asia/Colombo', KTM: 'Asia/Kathmandu', KBL: 'Asia/Kabul', TAS: 'Asia/Tashkent', ALA: 'Asia/Almaty',
  BKK: 'Asia/Bangkok', KUL: 'Asia/Kuala_Lumpur', SIN: 'Asia/Singapore', CGK: 'Asia/Jakarta', HKG: 'Asia/Hong_Kong', PEK: 'Asia/Shanghai', PVG: 'Asia/Shanghai', CAN: 'Asia/Shanghai', NRT: 'Asia/Tokyo', HND: 'Asia/Tokyo', ICN: 'Asia/Seoul',
  SYD: 'Australia/Sydney', MEL: 'Australia/Melbourne', JNB: 'Africa/Johannesburg', NBO: 'Africa/Nairobi', CMN: 'Africa/Casablanca'
};
// Hotel cities (lower case, substring match on the hotel's city / address).
const CITY_TZ = [
  ['makkah', 'Asia/Riyadh'], ['mecca', 'Asia/Riyadh'], ['madinah', 'Asia/Riyadh'], ['medina', 'Asia/Riyadh'], ['jeddah', 'Asia/Riyadh'], ['jiddah', 'Asia/Riyadh'], ['riyadh', 'Asia/Riyadh'], ['taif', 'Asia/Riyadh'], ['dammam', 'Asia/Riyadh'],
  ['dubai', 'Asia/Dubai'], ['abu dhabi', 'Asia/Dubai'], ['sharjah', 'Asia/Dubai'], ['doha', 'Asia/Qatar'], ['kuwait', 'Asia/Kuwait'], ['bahrain', 'Asia/Bahrain'], ['muscat', 'Asia/Muscat'],
  ['istanbul', 'Europe/Istanbul'], ['cairo', 'Africa/Cairo'], ['amman', 'Asia/Amman'], ['london', 'Europe/London'], ['manchester', 'Europe/London'], ['birmingham', 'Europe/London'],
  ['lahore', 'Asia/Karachi'], ['karachi', 'Asia/Karachi'], ['islamabad', 'Asia/Karachi'], ['peshawar', 'Asia/Karachi'], ['multan', 'Asia/Karachi'], ['sialkot', 'Asia/Karachi'],
  ['kuala lumpur', 'Asia/Kuala_Lumpur'], ['singapore', 'Asia/Singapore'], ['bangkok', 'Asia/Bangkok'], ['new york', 'America/New_York'], ['toronto', 'America/Toronto']
];
const valid = (tz) => { try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); return true; } catch (_) { return false; } };

/** Airport text such as "LHE", "Lahore (LHE)", "Allama Iqbal Intl LHE" -> IANA zone, or the agency zone when unknown. */
function forAirport(text) {
  const t = String(text || '');
  for (const m of t.toUpperCase().matchAll(/\b([A-Z]{3})\b/g)) if (AIRPORT_TZ[m[1]]) return { tz: AIRPORT_TZ[m[1]], source: 'airport' };
  return { tz: settings.getTimezone(), source: 'default' };
}
/** Hotel city / address text -> IANA zone, or the agency zone when unknown. */
function forCity(...texts) {
  const t = texts.filter(Boolean).join(' ').toLowerCase();
  for (const [name, tz] of CITY_TZ) if (t.includes(name) && valid(tz)) return { tz, source: 'city' };
  return { tz: settings.getTimezone(), source: 'default' };
}

module.exports = { AIRPORT_TZ, CITY_TZ, forAirport, forCity };
