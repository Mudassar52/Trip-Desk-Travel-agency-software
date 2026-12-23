const { getDb } = require('../../src/database/db');

/**
 * ONE currency for the whole software.
 *
 * The agency picks its currency once (Settings > Currency). Every invoice, payment, booking, supplier bill, account,
 * report and printout then uses it. There is no conversion anywhere: nothing is stored in a second currency, so there is
 * nothing to convert. Changing the currency relabels every record (see `setCurrency`); amounts are NOT recalculated.
 */

// code, name, symbol, decimals (digits after the point when an amount is shown)
const CURRENCIES = [
  ['PKR', 'Pakistani Rupee', 'Rs. ', 0], ['USD', 'US Dollar', '$', 2], ['GBP', 'British Pound', '£', 2], ['EUR', 'Euro', '€', 2],
  ['SAR', 'Saudi Riyal', 'SAR ', 2], ['AED', 'UAE Dirham', 'AED ', 2], ['INR', 'Indian Rupee', '₹', 2], ['BDT', 'Bangladeshi Taka', '৳', 2],
  ['LKR', 'Sri Lankan Rupee', 'Rs. ', 2], ['NPR', 'Nepalese Rupee', 'Rs. ', 2], ['AFN', 'Afghan Afghani', 'AFN ', 2], ['MVR', 'Maldivian Rufiyaa', 'MVR ', 2],
  ['QAR', 'Qatari Riyal', 'QAR ', 2], ['KWD', 'Kuwaiti Dinar', 'KWD ', 3], ['BHD', 'Bahraini Dinar', 'BHD ', 3], ['OMR', 'Omani Rial', 'OMR ', 3],
  ['JOD', 'Jordanian Dinar', 'JOD ', 3], ['IQD', 'Iraqi Dinar', 'IQD ', 0], ['IRR', 'Iranian Rial', 'IRR ', 0], ['ILS', 'Israeli Shekel', '₪', 2],
  ['LBP', 'Lebanese Pound', 'LBP ', 0], ['SYP', 'Syrian Pound', 'SYP ', 0], ['YER', 'Yemeni Rial', 'YER ', 0], ['TRY', 'Turkish Lira', '₺', 2],
  ['EGP', 'Egyptian Pound', 'E£', 2], ['MAD', 'Moroccan Dirham', 'MAD ', 2], ['DZD', 'Algerian Dinar', 'DZD ', 2], ['TND', 'Tunisian Dinar', 'TND ', 3],
  ['LYD', 'Libyan Dinar', 'LYD ', 3], ['SDG', 'Sudanese Pound', 'SDG ', 2], ['NGN', 'Nigerian Naira', '₦', 2], ['GHS', 'Ghanaian Cedi', 'GH₵', 2],
  ['KES', 'Kenyan Shilling', 'KSh ', 2], ['TZS', 'Tanzanian Shilling', 'TSh ', 2], ['UGX', 'Ugandan Shilling', 'USh ', 0], ['ETB', 'Ethiopian Birr', 'ETB ', 2],
  ['ZAR', 'South African Rand', 'R ', 2], ['XOF', 'West African CFA Franc', 'CFA ', 0], ['XAF', 'Central African CFA Franc', 'FCFA ', 0],
  ['CAD', 'Canadian Dollar', 'CA$', 2], ['AUD', 'Australian Dollar', 'A$', 2], ['NZD', 'New Zealand Dollar', 'NZ$', 2], ['CHF', 'Swiss Franc', 'CHF ', 2],
  ['SEK', 'Swedish Krona', 'SEK ', 2], ['NOK', 'Norwegian Krone', 'NOK ', 2], ['DKK', 'Danish Krone', 'DKK ', 2], ['PLN', 'Polish Zloty', 'PLN ', 2],
  ['CZK', 'Czech Koruna', 'CZK ', 2], ['HUF', 'Hungarian Forint', 'HUF ', 0], ['RON', 'Romanian Leu', 'RON ', 2], ['RUB', 'Russian Ruble', '₽', 2],
  ['UAH', 'Ukrainian Hryvnia', '₴', 2], ['JPY', 'Japanese Yen', '¥', 0], ['CNY', 'Chinese Yuan', 'CN¥', 2], ['HKD', 'Hong Kong Dollar', 'HK$', 2],
  ['KRW', 'South Korean Won', '₩', 0], ['SGD', 'Singapore Dollar', 'S$', 2], ['MYR', 'Malaysian Ringgit', 'RM ', 2], ['IDR', 'Indonesian Rupiah', 'Rp ', 0],
  ['THB', 'Thai Baht', '฿', 2], ['VND', 'Vietnamese Dong', '₫', 0], ['PHP', 'Philippine Peso', '₱', 2], ['BND', 'Brunei Dollar', 'B$', 2],
  ['KZT', 'Kazakhstani Tenge', '₸', 2], ['UZS', 'Uzbekistani Som', 'UZS ', 2], ['AZN', 'Azerbaijani Manat', '₼', 2], ['GEL', 'Georgian Lari', '₾', 2],
  ['MXN', 'Mexican Peso', 'MX$', 2], ['BRL', 'Brazilian Real', 'R$', 2], ['ARS', 'Argentine Peso', 'AR$', 2], ['CLP', 'Chilean Peso', 'CLP ', 0],
  ['COP', 'Colombian Peso', 'COP ', 0], ['PEN', 'Peruvian Sol', 'S/', 2]
].map(([code, name, symbol, decimals]) => ({ code, name, symbol, decimals }));

const BY_CODE = new Map(CURRENCIES.map((c) => [c.code, c]));
const DEFAULT = 'PKR';

function normCode(c) { return String(c || '').trim().toUpperCase(); }
function isSupported(code) { return BY_CODE.has(normCode(code)); }
function info(code) { return BY_CODE.get(normCode(code)) || { code: normCode(code) || DEFAULT, name: normCode(code), symbol: `${normCode(code)} `, decimals: 2 }; }

/** The agency's one currency (an ISO code such as PKR). Falls back to PKR if nothing valid is stored. */
function getCurrency(db = getDb()) {
  let row = null;
  try { row = db.prepare("SELECT value FROM settings WHERE key = 'default_currency'").get(); } catch (_) { /* settings not created yet */ }
  const code = normCode(row && row.value);
  return BY_CODE.has(code) ? code : DEFAULT;
}

function listCurrencies() { return CURRENCIES.slice(); }

/** Every table that has a `currency` column (found from the database itself, so a new table is never missed). */
function currencyTables(db) {
  const tables = db.prepare("SELECT table_name AS name FROM information_schema.tables WHERE table_schema='agency' AND table_type='BASE TABLE'").all().map((t) => t.name);
  return tables
    // Old/backup/legacy copies (e.g. exchange_rates_old_backup from the removed multi-currency feature) are not live data:
    // they may carry a UNIQUE(currency) constraint, so relabelling every row to one currency would fail. Leave them alone.
    .filter((t) => !/(_old|_backup|_bak|_legacy|_tmp|_temp)(_|$)/i.test(t) && !/^exchange_rates/i.test(t))
    .filter((t) => db.prepare(`PRAGMA table_info("${t}")`).all().some((c) => c.name === 'currency'));
}

/** Gives every record the agency currency. Only the label changes - amounts are never recalculated. */
function normalizeAll(db = getDb(), code = getCurrency(db)) {
  let touched = 0;
  for (const table of currencyTables(db)) {
    try {
      touched += db.prepare(`UPDATE "${table}" SET currency = ? WHERE currency IS DISTINCT FROM ?`).run(code, code).changes;
    } catch (err) {
      // One odd table (unique/check constraint on currency) must never stop the app from starting.
      console.warn(`[currency] Skipped "${table}": ${err.message}`);
    }
  }
  return touched;
}

/** Picks the agency currency (Settings). Relabels all existing records in one transaction. */
function setCurrency(code, userId = null) {
  const c = normCode(code);
  if (!BY_CODE.has(c)) throw new Error('Please choose a currency from the list.');
  const db = getDb();
  const before = getCurrency(db);
  db.transaction(() => {
    db.prepare("INSERT INTO settings (key, value) VALUES ('default_currency', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(c);
    normalizeAll(db, c);
    if (before !== c) {
      db.prepare("INSERT INTO audit_logs (user_id, action, record_type, description) VALUES (?, 'Currency Changed', 'settings', ?)")
        .run(userId, `Agency currency changed from ${before} to ${c}. Amounts were not recalculated.`);
    }
  })();
  return { currency: c, previous: before };
}

module.exports = { CURRENCIES, listCurrencies, getCurrency, getBaseCurrency: getCurrency, isSupported, info, normalizeAll, setCurrency };
