/**
 * Reads the two machine-readable lines at the bottom of a passport photo page (ICAO 9303, type TD3: 2 lines x 44 characters)
 * from text the staff paste or type in, and returns the fields it carries. There is no camera / OCR here (that would need an
 * image-recognition library): this saves typing the number, name, dates and nationality, and the check digits catch a typo.
 *
 * It never invents anything: place of issue and issue date are not in the MRZ and stay blank.
 */
const COUNTRIES = {
  PAK: 'Pakistan', SAU: 'Saudi Arabia', ARE: 'United Arab Emirates', GBR: 'United Kingdom', USA: 'United States', IND: 'India',
  BGD: 'Bangladesh', AFG: 'Afghanistan', CAN: 'Canada', AUS: 'Australia', DEU: 'Germany', FRA: 'France', TUR: 'Turkey',
  MYS: 'Malaysia', QAT: 'Qatar', KWT: 'Kuwait', OMN: 'Oman', BHR: 'Bahrain', EGY: 'Egypt', CHN: 'China', IRN: 'Iran',
  IRQ: 'Iraq', JOR: 'Jordan', LBN: 'Lebanon', SYR: 'Syria', AZE: 'Azerbaijan', IDN: 'Indonesia', LKA: 'Sri Lanka', NPL: 'Nepal',
  ITA: 'Italy', ESP: 'Spain', NLD: 'Netherlands', NOR: 'Norway', SWE: 'Sweden', IRL: 'Ireland', NZL: 'New Zealand', ZAF: 'South Africa'
};

const WEIGHTS = [7, 3, 1];
function charValue(ch) {
  if (ch >= '0' && ch <= '9') return ch.charCodeAt(0) - 48;
  if (ch >= 'A' && ch <= 'Z') return ch.charCodeAt(0) - 55;
  return 0; // '<'
}
function checkDigit(str) {
  let sum = 0;
  for (let i = 0; i < str.length; i++) sum += charValue(str[i]) * WEIGHTS[i % 3];
  return sum % 10;
}
const okCheck = (field, digit) => /^\d$/.test(digit) ? checkDigit(field) === Number(digit) : digit === '<' && /^<*$/.test(field);

function ymd(yymmdd, kind) {
  if (!/^\d{6}$/.test(yymmdd)) return '';
  const yy = Number(yymmdd.slice(0, 2)); const mm = yymmdd.slice(2, 4); const dd = yymmdd.slice(4, 6);
  const nowYY = new Date().getUTCFullYear() % 100;
  const century = kind === 'dob' ? (yy > nowYY ? 1900 : 2000) : 2000; // a birth year in the future means 19xx; an expiry is 20xx
  const iso = `${century + yy}-${mm}-${dd}`;
  const d = new Date(`${iso}T00:00:00Z`);
  return Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== iso ? '' : iso;
}

function parseMrz(text) {
  const lines = String(text || '').toUpperCase().split(/\r?\n/).map((l) => l.replace(/[^A-Z0-9<]/g, '')).filter(Boolean);
  const pair = lines.length >= 2 ? lines.slice(-2) : [];
  if (pair.length !== 2 || pair[0].length < 40 || pair[1].length < 40) {
    return { ok: false, error: 'Paste the two lines printed at the bottom of the passport photo page (each is 44 characters, made of letters, digits and "<").' };
  }
  const l1 = pair[0].padEnd(44, '<').slice(0, 44);
  const l2 = pair[1].padEnd(44, '<').slice(0, 44);
  if (l1[0] !== 'P') return { ok: false, error: 'This is not a passport MRZ (the first line must start with P). ID cards and visas use a different layout.' };

  const issuing = l1.slice(2, 5).replace(/</g, '');
  const [surnameRaw, givenRaw = ''] = l1.slice(5).split('<<');
  const clean = (v) => v.replace(/</g, ' ').replace(/\s+/g, ' ').trim();
  const fullName = [clean(givenRaw), clean(surnameRaw)].filter(Boolean).join(' ');

  const number = l2.slice(0, 9); const numberChk = l2[9];
  const nationality = l2.slice(10, 13).replace(/</g, '');
  const dob = l2.slice(13, 19); const dobChk = l2[19];
  const sex = l2[20]; const exp = l2.slice(21, 27); const expChk = l2[27];

  const warnings = [];
  if (!okCheck(number, numberChk)) warnings.push('passport number check digit does not match - re-check the number');
  if (!okCheck(dob, dobChk)) warnings.push('date of birth check digit does not match');
  if (!okCheck(exp, expChk)) warnings.push('expiry date check digit does not match');

  return {
    ok: true,
    warnings,
    fields: {
      full_name: fullName,
      passport_number: number.replace(/</g, ''),
      passport_country: COUNTRIES[issuing] || issuing,
      nationality: COUNTRIES[nationality] || nationality,
      date_of_birth: ymd(dob, 'dob'),
      gender: sex === 'M' ? 'Male' : sex === 'F' ? 'Female' : '',
      passport_expiry_date: ymd(exp, 'exp')
    }
  };
}

module.exports = { parseMrz, checkDigit };
