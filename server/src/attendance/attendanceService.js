const { UUID } = require('../activity/activityCore');
const { AuthError } = require('../services/authService');
const { createCorrections, applyCorrections } = require('./corrections');
const core = require('./attendanceCore');

class AttendanceError extends Error { constructor(code, message, status = 400) { super(message); this.code = code; this.status = status; } }
const MONITOR = 'view_staff_monitoring'; const MANAGE = 'manage_attendance';
const EVENT_TYPES = ['login', 'logout', 'break_start', 'break_end', 'app_start', 'app_crash'];
const STATES = ['active', 'idle', 'break', 'locked'];
const MODULE = /^[a-z][a-z0-9_]{1,39}$/i;
const MAX_BATCH = 200; const MAX_AGE = 90 * 86400e3; const MAX_FUTURE = 5 * 60e3; const MAX_SEGMENT = 12 * 3600e3; const MAX_RANGE_DAYS = 62;
const STALE_MS = 90 * 1000;          // no heartbeat for this long = the person is shown as Offline (disconnected), never as "PC switched off"

function createAttendanceService({ store, users, activityStore = null, auth, now = () => Date.now() }) {
  const iso = (ms) => new Date(ms).toISOString();
  const forbid = () => { throw new AuthError('FORBIDDEN', 'You do not have permission to do that.', 403); };
  const canMonitor = (p) => auth.hasCapability(p, MONITOR);
  const audit = (action, actor, detail) => (users.appendAudit ? users.appendAudit({ at: iso(now()), actor_id: actor, action, entity: 'attendance', entity_id: null, detail }) : null);
  const settings = async () => core.validateSettings((await store.getSettings()) || {});
  const dateOk = (v, what) => { const t = Date.parse(v); if (!Number.isFinite(t)) return { reason: `${what} is not a date` }; if (t > now() + MAX_FUTURE) return { reason: `${what} is in the future` }; if (t < now() - MAX_AGE) return { reason: `${what} is too old` }; return { t }; };
  const batch = (arr) => { if (!Array.isArray(arr) || arr.length < 1 || arr.length > MAX_BATCH) throw new AttendanceError('VALIDATION', `Send 1 to ${MAX_BATCH} records.`); };

  /** The person and device come from the verified session; the client only reports WHAT happened and WHEN (original time is kept). */
  async function recordEvents(p, events) {
    batch(events); const rows = []; const results = [];
    for (const e of events) {
      const x = e && typeof e === 'object' ? e : {};
      const d = dateOk(x.at, 'at');
      if (!UUID.test(String(x.id))) results.push({ id: null, status: 'rejected', reason: 'id must be a UUID' });
      else if (!EVENT_TYPES.includes(x.type)) results.push({ id: x.id, status: 'rejected', reason: 'type is not valid' });
      else if (d.reason) results.push({ id: x.id, status: 'rejected', reason: d.reason });
      else rows.push({ id: String(x.id).toLowerCase(), userId: p.userId, deviceId: p.deviceId, type: x.type, at: iso(d.t) });
    }
    const uniq = []; const seen = new Set(); for (const r of rows) { if (seen.has(r.id)) results.push({ id: r.id, status: 'duplicate' }); else { seen.add(r.id); uniq.push(r); } }
    const { duplicates } = uniq.length ? await store.appendEvents(uniq) : { duplicates: [] }; const dup = new Set(duplicates);
    for (const r of uniq) results.push({ id: r.id, status: dup.has(r.id) ? 'duplicate' : 'recorded' });
    return { results, recorded: results.filter((r) => r.status === 'recorded').length };
  }

  async function recordSegments(p, segments) {
    batch(segments); const rows = []; const results = [];
    for (const g of segments) {
      const x = g && typeof g === 'object' ? g : {}; const a = dateOk(x.startAt, 'startAt'); const b = dateOk(x.endAt, 'endAt');
      let reason = null;
      if (!UUID.test(String(x.id))) reason = 'id must be a UUID'; else if (!STATES.includes(x.state)) reason = 'state is not valid';
      else if (a.reason) reason = a.reason; else if (b.reason) reason = b.reason; else if (b.t <= a.t) reason = 'endAt must be after startAt'; else if (b.t - a.t > MAX_SEGMENT) reason = 'segment is longer than 12 hours';
      else if (x.module != null && !MODULE.test(String(x.module))) reason = 'module is not valid';
      if (reason) results.push({ id: x.id && UUID.test(String(x.id)) ? x.id : null, status: 'rejected', reason });
      else rows.push({ id: String(x.id).toLowerCase(), userId: p.userId, deviceId: p.deviceId, state: x.state, module: x.module ? String(x.module).toLowerCase() : null, startAt: iso(a.t), endAt: iso(b.t) });
    }
    const uniq = []; const seen = new Set(); for (const r of rows) { if (seen.has(r.id)) results.push({ id: r.id, status: 'duplicate' }); else { seen.add(r.id); uniq.push(r); } }
    const { duplicates } = uniq.length ? await store.appendSegments(uniq) : { duplicates: [] }; const dup = new Set(duplicates);
    for (const r of uniq) results.push({ id: r.id, status: dup.has(r.id) ? 'duplicate' : 'recorded' });
    return { results, recorded: results.filter((r) => r.status === 'recorded').length };
  }

  /** Live status beat. The server stamps its own receive time, so a wrong device clock cannot fake being online. */
  async function heartbeat(p, b = {}) {
    const state = b.state === undefined ? 'active' : b.state;
    if (![...STATES, 'online', 'unknown'].includes(state)) throw new AttendanceError('VALIDATION', 'state is not valid.');
    if (b.module != null && !MODULE.test(String(b.module))) throw new AttendanceError('VALIDATION', 'module is not valid.');
    const li = b.lastInputAt == null ? null : Date.parse(b.lastInputAt); const ls = b.lastSyncAt == null ? null : Date.parse(b.lastSyncAt);
    await store.upsertPresence({ userId: p.userId, deviceId: p.deviceId, state, module: b.module ? String(b.module).toLowerCase() : null, lastInputAt: Number.isFinite(li) && li <= now() + MAX_FUTURE ? iso(li) : null, lastHeartbeatAt: iso(now()), appVisible: typeof b.appVisible === 'boolean' ? b.appVisible : undefined, lastSyncAt: Number.isFinite(ls) && ls <= now() + MAX_FUTURE ? iso(ls) : null });
    return { ok: true, serverTime: iso(now()), settings: await settings() };
  }

  function statusOf(presence, lastEvent, nowMs) {
    const latest = presence.slice().sort((a, b) => Date.parse(b.lastHeartbeatAt) - Date.parse(a.lastHeartbeatAt))[0];
    if (lastEvent && lastEvent.type === 'logout' && (!latest || Number(lastEvent.at) >= Date.parse(latest.lastHeartbeatAt))) return { status: 'offline', device: 'signed_out', latest };
    if (!latest) return { status: 'offline', device: 'never_seen', latest };
    if (nowMs - Date.parse(latest.lastHeartbeatAt) > STALE_MS) return { status: 'offline', device: 'disconnected', latest };    // honest: we only know the heartbeat stopped
    const map = { active: 'active', idle: 'idle', break: 'on_break', locked: 'locked', online: 'online', unknown: 'unknown' };
    return { status: map[latest.state] || 'unknown', device: latest.state === 'locked' ? 'locked_or_sleeping' : latest.state === 'unknown' ? 'unknown' : 'connected', latest };
  }

  /** Owner / manager table + cards for one local day (default today). */
  async function live(p) {
    if (!canMonitor(p)) forbid();
    const st = await settings(); const t = now(); const [dayStart, dayEnd] = core.localDay(t, st.utcOffsetMinutes);
    const lookback = iso(dayStart - 12 * 3600e3);
    const [list, roles, presence, events, segments] = await Promise.all([users.listUsers(), users.listRoles(), store.listPresence(), store.listEvents({ from: lookback }), store.listSegments({ from: lookback, to: iso(dayEnd) })]);
    const acts = activityStore ? await activityStore.summary({ from: iso(dayStart), to: iso(dayEnd) }) : { byUser: [] };
    const doneBy = new Map(acts.byUser.map((u) => [u.userId, u.count]));
    const rows = []; const num = (x) => Date.parse(x);
    for (const u of list.filter((x) => x.isActive)) {
      const myEv = events.filter((e) => e.userId === u.id).map((e) => ({ ...e, at: num(e.at), deviceId: e.deviceId }));
      const mySeg = segments.filter((g) => g.userId === u.id).map((g) => ({ ...g, startAt: num(g.startAt), endAt: num(g.endAt) }));
      const { sessions } = core.sessionsFromEvents(myEv, mySeg, t); const b = core.breakdown({ sessions, segments: mySeg, from: dayStart, to: Math.min(dayEnd, t) });
      const mine = presence.filter((x) => x.userId === u.id); const s = statusOf(mine, myEv.filter((e) => e.type === 'login' || e.type === 'logout').pop(), t);
      const todayLogins = myEv.filter((e) => e.type === 'login' && e.at >= dayStart && e.at < dayEnd);
      const lastSync = mine.map((x) => x.lastSyncAt).filter(Boolean).sort().pop() || null;
      rows.push({ userId: u.id, name: u.fullName, role: u.roleName, status: s.status, deviceStatus: s.device, loginAt: todayLogins.length ? iso(todayLogins[0].at) : null,
        lastActivityAt: s.latest ? s.latest.lastInputAt : null, lastHeartbeatAt: s.latest ? s.latest.lastHeartbeatAt : null, activeMs: b.activeMs, idleMs: b.idleMs, breakMs: b.breakMs, disconnectedMs: b.disconnectedMs, completedActivities: doneBy.get(u.id) || 0, lastSyncAt: lastSync });
    }
    const count = (k) => rows.filter((r) => r.status === k).length; const sum = (k) => rows.reduce((n, r) => n + r[k], 0);
    await audit('attendance.live_viewed', p.userId, {});
    return { day: core.localDate(t, st.utcOffsetMinutes), rows, cards: { totalStaff: rows.length, active: count('active') + count('online'), idle: count('idle'), onBreak: count('on_break'), offline: count('offline'), locked: count('locked'), unknown: count('unknown'), activeMs: sum('activeMs'), idleMs: sum('idleMs'), completedActivities: sum('completedActivities') } };
  }

  /** Daily rows per person for a date range (each side of the range is a local calendar day, yyyy-mm-dd). */
  async function report(p, f = {}) {
    const st = await settings(); const monitor = canMonitor(p); const userId = f.userId || (monitor ? null : p.userId);
    if (!monitor && userId !== p.userId) forbid();
    const dt = (v, n) => { if (!/^\d{4}-\d{2}-\d{2}$/.test(String(v)) || !Number.isFinite(Date.parse(v))) throw new AttendanceError('VALIDATION', `${n} must be a date like 2026-12-03.`); return Date.parse(v); };
    const fromDay = dt(f.from, 'from'); const toDay = dt(f.to, 'to');
    if (toDay < fromDay) throw new AttendanceError('VALIDATION', 'to is before from.'); if ((toDay - fromDay) / 86400e3 + 1 > MAX_RANGE_DAYS) throw new AttendanceError('VALIDATION', `Choose at most ${MAX_RANGE_DAYS} days.`);
    const off = st.utcOffsetMinutes * 60000; const start = fromDay - off; const end = toDay + 86400e3 - off;
    const [list, events, segments] = await Promise.all([users.listUsers(), store.listEvents({ userId, from: iso(start - 12 * 3600e3), to: iso(end) }), store.listSegments({ userId, from: iso(start - 12 * 3600e3), to: iso(end) })]);
    const t = now(); const out = [];
    for (const u of list.filter((x) => !userId || x.id === userId)) {
      const myEv = events.filter((e) => e.userId === u.id).map((e) => ({ ...e, at: Date.parse(e.at) })); const mySeg = segments.filter((g) => g.userId === u.id).map((g) => ({ ...g, startAt: Date.parse(g.startAt), endAt: Date.parse(g.endAt) }));
      const { sessions, unclosed } = core.sessionsFromEvents(myEv, mySeg, t);
      for (let d = start; d < end; d += 86400e3) {
        const b = core.breakdown({ sessions, segments: mySeg, from: d, to: d + 86400e3 }); if (!b.sessionMs && !mySeg.some((g) => g.endAt > d && g.startAt < d + 86400e3)) continue;
        const logins = myEv.filter((e) => e.type === 'login' && e.at >= d && e.at < d + 86400e3); const outs = myEv.filter((e) => e.type === 'logout' && e.at >= d && e.at < d + 86400e3);
        const open = unclosed.some((x) => x >= d && x < d + 86400e3);
        const l = core.lateness({ firstLogin: logins.length ? logins[0].at : null, lastLogout: outs.length ? outs[outs.length - 1].at : null, dayStart: d, settings: st, unclosed: open });
        let activities = null; if (activityStore) activities = (await activityStore.summary({ userId: u.id, from: iso(d), to: iso(d + 86400e3) })).total;
        out.push({ date: core.localDate(d, st.utcOffsetMinutes), userId: u.id, name: u.fullName, firstLogin: logins.length ? iso(logins[0].at) : null, lastLogout: outs.length ? iso(outs[outs.length - 1].at) : null, endedWithoutLogout: open, ...b, ...l, moduleMs: core.moduleTime(mySeg, d, d + 86400e3), breakOverMinutes: Math.max(0, Math.round(b.breakMs / 60000) - st.breakMinutesAllowed), completedActivities: activities });
      }
    }
    if (monitor && !(userId === p.userId)) await audit('attendance.report_viewed', p.userId, { userId: userId || 'all', from: f.from, to: f.to });
    const rows = applyCorrections(out, await store.approvedCorrections(userId, f.from, f.to), st);
    const sum = (k) => rows.reduce((n, r) => n + r[k], 0);
    return { settings: st, rows, totals: { sessionMs: sum('sessionMs'), activeMs: sum('activeMs'), idleMs: sum('idleMs'), breakMs: sum('breakMs'), disconnectedMs: sum('disconnectedMs'), lockedMs: sum('lockedMs'), completedActivities: sum('completedActivities') } };
  }

  async function getSettings(p) { void p; return settings(); }
  async function setSettings(p, data) {
    if (!auth.hasCapability(p, MANAGE)) forbid();
    let clean; try { clean = core.validateSettings(data || {}); } catch (e) { throw new AttendanceError('VALIDATION', e.message); }
    const before = await settings(); await store.setSettings(clean); await audit('attendance.settings_changed', p.userId, { before, after: clean }); return clean;
  }
  return { ...createCorrections({ store, auth, audit, now }), recordEvents, recordSegments, heartbeat, live, report, getSettings, setSettings, AttendanceError, STALE_MS };
}
module.exports = { createAttendanceService, AttendanceError };
