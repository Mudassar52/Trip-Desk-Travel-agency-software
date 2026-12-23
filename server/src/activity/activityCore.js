/** Rules for activity events (shared by the service and tests). Nothing here touches a database. */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ACTION = /^[a-z][a-z0-9_.]{1,59}$/i;
const MODULE = /^[a-z][a-z0-9_]{1,39}$/i;
const SECRET_KEY = /pass(word)?|token|secret|authorization|refresh|api[_-]?key|otp/i;
const MAX_VALUE_CHARS = 4000;
const MAX_AGE_MS = 90 * 24 * 3600 * 1000;       // an offline device may upload old events, but not forever-old ones
const MAX_FUTURE_MS = 5 * 60 * 1000;            // clock skew allowance

/** Removes anything that looks like a secret, from any depth. The log must never become a place where passwords or tokens are kept. */
function redact(v, depth = 0) {
  if (v === null || v === undefined) return v;
  if (depth > 6) return '[deep]';
  if (Array.isArray(v)) return v.slice(0, 50).map((x) => redact(x, depth + 1));
  if (typeof v === 'object') return Object.fromEntries(Object.entries(v).slice(0, 60).map(([k, x]) => [k, SECRET_KEY.test(k) ? '[redacted]' : redact(x, depth + 1)]));
  if (typeof v === 'string') return v.length > 500 ? v.slice(0, 500) + '...' : v;
  return v;
}
function limitValue(v) {
  if (v === undefined || v === null) return null;
  const r = redact(v);
  return JSON.stringify(r).length > MAX_VALUE_CHARS ? { truncated: true } : r;
}

/** -> { ok: true, event } or { ok: false, reason }. The person and device are NOT read from the input. */
function checkEvent(raw, nowMs) {
  const e = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  if (!UUID.test(String(e.id))) return { ok: false, reason: 'id must be a UUID' };
  if (!ACTION.test(String(e.action))) return { ok: false, reason: 'action is not valid' };
  if (!MODULE.test(String(e.module))) return { ok: false, reason: 'module is not valid' };
  const at = Date.parse(e.occurredAt);
  if (!Number.isFinite(at)) return { ok: false, reason: 'occurredAt is not a date' };
  if (at > nowMs + MAX_FUTURE_MS) return { ok: false, reason: 'occurredAt is in the future' };
  if (at < nowMs - MAX_AGE_MS) return { ok: false, reason: 'occurredAt is too old' };
  if (e.origin !== 'online' && e.origin !== 'offline') return { ok: false, reason: 'origin must be online or offline' };
  return { ok: true, event: {
    id: String(e.id).toLowerCase(), action: String(e.action), module: String(e.module).toLowerCase(),
    recordRef: e.recordRef == null ? null : String(e.recordRef).slice(0, 120),
    prevValue: limitValue(e.prevValue), newValue: limitValue(e.newValue),
    origin: e.origin, success: e.success !== false, occurredAt: new Date(at).toISOString()
  } };
}
module.exports = { checkEvent, redact, UUID };
