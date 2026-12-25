/**
 * Shared date helper for money records. A payment may be back-dated but never future-dated;
 * the day the user chose is stored together with the current time of day, so ordering stays stable.
 * Returns null when no date was given (the caller then uses datetime('now')).
 */
function resolvePaymentDate(db, raw) {
  if (!raw) return null;
  const day = String(raw).slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || Number.isNaN(Date.parse(day)) || new Date(day).toISOString().slice(0, 10) !== day) throw new Error('Payment date is not a valid date.');
  const today = db.prepare("SELECT date('now') AS d").get().d;
  if (day > today) throw new Error('A payment cannot be dated in the future.');
  const time = db.prepare("SELECT time('now') AS t").get().t;
  return `${day} ${time}`;
}
module.exports = { resolvePaymentDate };
