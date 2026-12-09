/**
 * Pure time arithmetic for attendance (no database, no clock). All times are epoch milliseconds.
 * Rules (from the spec): overlapping records are never double counted; idle is not productive; time with no record inside a logged-in
 * session is "disconnected / unknown", never guessed to be work.
 */
const PRIORITY = { break: 4, active: 3, idle: 2, locked: 1 };
const DEFAULTS = { utcOffsetMinutes: 300, workStart: '09:00', workEnd: '17:00', graceMinutes: 10, idleThresholdMinutes: 5, breakMinutesAllowed: 60, retentionDays: 365 };

const mergeIntervals = (list) => {
  const a = list.filter(([s, e]) => e > s).sort((x, y) => x[0] - y[0]); const out = [];
  for (const [s, e] of a) { const l = out[out.length - 1]; if (l && s <= l[1]) l[1] = Math.max(l[1], e); else out.push([s, e]); }
  return out;
};
const clip = ([s, e], from, to) => [Math.max(s, from), Math.min(e, to)];
const total = (list) => list.reduce((n, [s, e]) => n + Math.max(0, e - s), 0);

/** Sessions from login/logout events of one person (any device). Overlapping sessions merge, so two computers never count twice. */
function sessionsFromEvents(events, segments, nowMs) {
  const ev = events.filter((e) => e.type === 'login' || e.type === 'logout').sort((a, b) => a.at - b.at);
  const open = new Map(); const out = []; const unclosed = [];
  const lastSeenAfter = (start, device) => segments.filter((g) => (g.deviceId || '') === (device || '') && g.endAt > start).reduce((m, g) => Math.max(m, g.endAt), start);
  for (const e of ev) {
    const key = e.deviceId || '';
    if (e.type === 'login') { if (!open.has(key)) open.set(key, e.at); }
    else if (open.has(key)) { out.push([open.get(key), e.at]); open.delete(key); }
  }
  for (const [key, start] of open) { const end = Math.min(nowMs, Math.max(lastSeenAfter(start, key || undefined), start)); out.push([start, end]); unclosed.push(start); }
  return { sessions: mergeIntervals(out), unclosed };
}

/** Splits [from,to) into active / idle / break / locked / disconnected for one person. Highest priority wins where records overlap. */
function breakdown({ sessions, segments, from, to }) {
  const sess = mergeIntervals(sessions.map((s) => clip(s, from, to)));
  const segs = segments.map((g) => ({ ...g, s: Math.max(g.startAt, from), e: Math.min(g.endAt, to) })).filter((g) => g.e > g.s);
  const inSession = (s, e) => sess.some(([a, b]) => s < b && e > a);
  const points = [...new Set([...sess.flat(), ...segs.flatMap((g) => [g.s, g.e])])].sort((a, b) => a - b);
  const r = { sessionMs: total(sess), activeMs: 0, idleMs: 0, breakMs: 0, lockedMs: 0, disconnectedMs: 0, byModule: {} };
  for (let i = 0; i + 1 < points.length; i++) {
    const s = points[i]; const e = points[i + 1]; if (!inSession(s, e)) continue;
    const cover = segs.filter((g) => g.s <= s && g.e >= e);
    if (!cover.length) { r.disconnectedMs += e - s; continue; }
    const win = cover.reduce((b, g) => (PRIORITY[g.state] > PRIORITY[b.state] ? g : b));
    r[`${win.state}Ms`] += e - s;
    if (win.state === 'active') { const m = win.module || 'unknown'; r.byModule[m] = (r.byModule[m] || 0) + (e - s); }
  }
  return r;
}

/** Active time per ERP section; time on two devices at once is counted once. */
function moduleTime(segments, from, to) {
  const out = {}; let covered = from;
  for (const g of segments.filter((x) => x.state === 'active').sort((a, b) => a.startAt - b.startAt)) {
    const start = Math.max(g.startAt, covered); const end = Math.min(g.endAt, to);
    if (end <= start) continue;
    const key = g.module || 'other'; out[key] = (out[key] || 0) + (end - start); covered = end;
  }
  return out;
}

const hm = (t) => { const m = /^(\d{1,2}):(\d{2})$/.exec(String(t)); if (!m || +m[1] > 23 || +m[2] > 59) return null; return +m[1] * 60 + +m[2]; };
/** Local calendar day (by the agency's UTC offset) containing `ms`: [startMs, endMs). */
function localDay(ms, offsetMin) { const off = offsetMin * 60000; const start = Math.floor((ms + off) / 86400000) * 86400000 - off; return [start, start + 86400000]; }
const localDate = (ms, offsetMin) => new Date(ms + offsetMin * 60000).toISOString().slice(0, 10);

/** Late / early for one day, from the first login and last logout. Only judged on days with a session. */
function lateness({ firstLogin, lastLogout, dayStart, settings, unclosed }) {
  const ws = hm(settings.workStart); const we = hm(settings.workEnd); if (ws === null || we === null || firstLogin == null) return { lateMinutes: 0, earlyMinutes: 0 };
  const inMin = Math.round((firstLogin - dayStart) / 60000);
  const lateMinutes = Math.max(0, inMin - ws - settings.graceMinutes);
  const earlyMinutes = unclosed || lastLogout == null ? 0 : Math.max(0, we - Math.round((lastLogout - dayStart) / 60000));
  return { lateMinutes, earlyMinutes };
}

function validateSettings(s) {
  const o = { ...DEFAULTS, ...s }; const err = (m) => { throw Object.assign(new Error(m), { code: 'VALIDATION' }); };
  if (hm(o.workStart) === null || hm(o.workEnd) === null) err('Working hours must look like 09:00.');
  if (hm(o.workEnd) <= hm(o.workStart)) err('Work end must be after work start.');
  const int = (k, min, max) => { if (!Number.isInteger(o[k]) || o[k] < min || o[k] > max) err(`${k} must be a whole number from ${min} to ${max}.`); };
  int('graceMinutes', 0, 120); int('idleThresholdMinutes', 1, 60); int('breakMinutesAllowed', 0, 480); int('utcOffsetMinutes', -720, 840); int('retentionDays', 30, 3650);
  return Object.fromEntries(Object.keys(DEFAULTS).map((k) => [k, o[k]]));
}
module.exports = { moduleTime, PRIORITY, DEFAULTS, mergeIntervals, sessionsFromEvents, breakdown, localDay, localDate, lateness, validateSettings, hm };
