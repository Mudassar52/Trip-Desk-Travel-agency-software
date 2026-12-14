/**
 * Passport expiry alerts for EVERYONE who has a passport on file: customers AND travellers (the old alerts only looked at
 * the travellers table, so a customer who was never made a traveller never alerted).
 *
 * A customer whose own traveller record ("Self", or the same passport number) exists is counted once, as the traveller.
 * Each row also carries the person's next trip (so staff can see who is about to travel on a passport that is about to
 * expire) and a trip_risk using the same rule as bookings: expires before departure = block, under N months after = warn.
 */
const { getDb } = require('../../src/database/db');
const passportRules = require('./passportRules');

const NORM = passportRules.NORM_SQL;
const WINDOWS = [7, 30, 60, 90];

function daysBetween(fromIso, toIso) {
  const a = new Date(`${fromIso}T00:00:00Z`).getTime();
  const b = new Date(`${String(toIso).slice(0, 10)}T00:00:00Z`).getTime();
  return Math.round((b - a) / 86400000);
}

function requiredMonths() {
  const n = Number(require('./workflowSettings').num('wf_passport_months'));
  return Number.isFinite(n) && n > 0 ? n : 6;
}

function loadAll() {
  const db = getDb();
  const today = db.prepare("SELECT date('now') AS d").get().d;
  const months = requiredMonths();

  const travellers = db.prepare(
    `SELECT t.id, 'Traveller' AS kind, t.full_name AS name, t.customer_id, c.full_name AS owner_name,
            COALESCE(NULLIF(c.phone, ''), c.whatsapp) AS phone, t.relationship, t.nationality,
            t.passport_number, t.passport_expiry_date AS expiry, t.passport_country, t.passport_place_of_issue AS place_of_issue, t.passport_scan_path AS scan_path
     FROM travellers t LEFT JOIN customers c ON c.id = t.customer_id
     WHERE TRIM(COALESCE(t.passport_expiry_date, '')) <> ''`
  ).all();

  const customers = db.prepare(
    `SELECT c.id, 'Customer' AS kind, c.full_name AS name, c.id AS customer_id, c.full_name AS owner_name,
            COALESCE(NULLIF(c.phone, ''), c.whatsapp) AS phone, NULL AS relationship, c.nationality,
            c.passport_number, c.passport_expiry_date AS expiry, c.passport_country, c.passport_place_of_issue AS place_of_issue, c.passport_scan_path AS scan_path
     FROM customers c
     WHERE TRIM(COALESCE(c.passport_expiry_date, '')) <> ''
       AND NOT EXISTS (
         SELECT 1 FROM travellers t WHERE t.customer_id = c.id
           AND (LOWER(COALESCE(t.relationship, '')) = 'self'
                OR (${NORM('t.passport_number')} <> '' AND ${NORM('t.passport_number')} = ${NORM('c.passport_number')}))
       )`
  ).all();

  const custTrip = db.prepare(
    `SELECT MIN(departure_date) AS d FROM bookings
     WHERE customer_id = ? AND COALESCE(status, '') NOT IN ('Cancelled', 'Completed') AND departure_date IS NOT NULL AND departure_date >= date('now')`
  );
  const travTrip = db.prepare(
    `SELECT MIN(b.departure_date) AS d FROM bookings b JOIN booking_travellers bt ON bt.booking_id = b.id
     WHERE bt.traveller_id = ? AND COALESCE(b.status, '') NOT IN ('Cancelled', 'Completed') AND b.departure_date IS NOT NULL AND b.departure_date >= date('now')`
  );

  const rows = [...travellers, ...customers].map((r) => {
    let trip = null;
    if (r.kind === 'Customer') trip = custTrip.get(r.id).d;
    else {
      trip = travTrip.get(r.id).d;
      if (!trip && r.customer_id && String(r.relationship || '').toLowerCase() === 'self') trip = custTrip.get(r.customer_id).d;
    }
    const risk = passportRules.expiryAgainstDeparture(r.expiry, trip, months);
    return {
      ...r,
      expiry: String(r.expiry).slice(0, 10),
      days_left: daysBetween(today, r.expiry),
      next_departure: trip || null,
      trip_risk: risk.level === 'unknown' ? null : risk.level,
      trip_risk_message: risk.message || ''
    };
  });
  return { rows, today, months };
}

function summarise(rows, db) {
  const out = { expired: 0, within_7: 0, within_30: 0, within_60: 0, within_90: 0, total_with_expiry: rows.length, trip_problems: 0, missing_expiry: 0 };
  for (const r of rows) {
    if (r.days_left < 0) out.expired += 1;
    else {
      for (const w of WINDOWS) if (r.days_left <= w) out[`within_${w}`] += 1;
    }
    if (r.trip_risk === 'block' || r.trip_risk === 'warn') out.trip_problems += 1;
  }
  out.missing_expiry = db.prepare(
    `SELECT (SELECT COUNT(*) FROM travellers WHERE TRIM(COALESCE(passport_number,'')) <> '' AND TRIM(COALESCE(passport_expiry_date,'')) = '')
          + (SELECT COUNT(*) FROM customers WHERE TRIM(COALESCE(passport_number,'')) <> '' AND TRIM(COALESCE(passport_expiry_date,'')) = '') AS n`
  ).get().n;
  return out;
}

/**
 * Filters: days (1-3650, default 90), state ('upcoming' = expires within `days`, 'expired' = already expired, 'all' = both),
 * kind ('All' | 'Customer' | 'Traveller'), search (name / passport number / phone / country), travellingOnly (has a booked trip
 * ahead), tripProblemsOnly (passport will not cover the next trip).
 */
function list({ days = 90, state = 'upcoming', kind = 'All', search = '', travellingOnly = false, tripProblemsOnly = false } = {}) {
  const n = Math.floor(Number(days));
  if (!Number.isFinite(n) || n < 1 || n > 3650) throw new Error('Days must be a whole number between 1 and 3650.');
  if (!['upcoming', 'expired', 'all'].includes(state)) throw new Error('State must be upcoming, expired or all.');
  const db = getDb();
  const { rows: all, today } = loadAll();
  const q = String(search || '').trim().toLowerCase();

  let rows = all.filter((r) => {
    if (state === 'upcoming' && !(r.days_left >= 0 && r.days_left <= n)) return false;
    if (state === 'expired' && !(r.days_left < 0)) return false;
    if (state === 'all' && !(r.days_left <= n)) return false;
    if (kind !== 'All' && r.kind !== kind) return false;
    if (travellingOnly && !r.next_departure) return false;
    if (tripProblemsOnly && !(r.trip_risk === 'block' || r.trip_risk === 'warn')) return false;
    if (q && ![r.name, r.owner_name, r.passport_number, r.phone, r.passport_country, r.nationality].some((v) => String(v || '').toLowerCase().includes(q))) return false;
    return true;
  });
  rows = rows.sort((a, b) => a.days_left - b.days_left || String(a.name).localeCompare(String(b.name)));
  return { rows, summary: summarise(all, db), asOf: today, days: n, state };
}

function summary() {
  const { rows } = loadAll();
  return summarise(rows, getDb());
}

/** Next to expire (including already expired ones are NOT included): feeds the Dashboard and Notifications. */
function expiringSoon(days = 90, limit = null) {
  const { rows } = loadAll();
  const r = rows.filter((x) => x.days_left >= 0 && x.days_left <= days).sort((a, b) => a.days_left - b.days_left);
  return limit ? r.slice(0, limit) : r;
}

// ---- scanned passport copy: a link (file path) kept next to the passport number ----
const SCAN_EXT = ['pdf', 'jpg', 'jpeg', 'png', 'webp', 'tif', 'tiff', 'bmp'];

async function pickScan() {
  const { dialog } = require('../../platform');
  const res = await dialog.showOpenDialog({ title: 'Choose the scanned passport copy', properties: ['openFile'], filters: [{ name: 'Scan (PDF / image)', extensions: SCAN_EXT }] });
  if (res.canceled || !res.filePaths || !res.filePaths[0]) return { path: null };
  const path=require('path'),fs=require('fs');
  const ext=path.extname(res.filePaths[0]).toLowerCase();
  if(!SCAN_EXT.includes(ext.slice(1)))throw Error('Select a PDF or image.');
  const dir=path.join(require('../../platform').root,'scans');
  fs.mkdirSync(dir,{recursive:true,mode:0o700});
  const dest=path.join(dir,require('crypto').randomUUID()+ext);
  fs.copyFileSync(res.filePaths[0],dest,fs.constants.COPYFILE_EXCL);
  return {path:dest};
}

async function viewScan(filePath) {
  const fs = require('fs');
  const path = require('path');
  const p = String(filePath || '').trim();
  if (!p) throw new Error('No scan is linked.');
  if (!SCAN_EXT.includes(path.extname(p).slice(1).toLowerCase())) throw new Error('Only a PDF or image scan can be opened from here.');
  if (!fs.existsSync(p)) throw new Error('The linked scan was not found at that location. It may have been moved or deleted - choose it again.');
  const { shell } = require('../../platform');
  const err = await shell.openPath(p);
  if (err) throw new Error(err);
  return { success: true };
}

module.exports = { list, summary, expiringSoon, pickScan, viewScan, WINDOWS };
