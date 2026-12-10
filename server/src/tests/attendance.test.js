const fs = require('fs'); const path = require('path');
const { createMemoryStore } = require('../database/memoryStore');
const { createMemoryActivityStore } = require('../activity/memoryActivityStore');
const { createMemoryAttendanceStore } = require('../attendance/memoryAttendanceStore');
const { createAttendanceService } = require('../attendance/attendanceService');
const { createAuthService } = require('../services/authService');
const { createDispatcher } = require('../http/dispatch');
const { seedRoles } = require('../services/bootstrap');
const { hashPassword } = require('../security/password');

const FAST = { N: 1024, r: 8, p: 1 };
const dev = (n) => `${String(n).repeat(8)}-${String(n).repeat(4)}-4${String(n).repeat(3)}-8${String(n).repeat(3)}-${String(n).repeat(12)}`;
let k = 0; const id = () => `eeeeeeee-eeee-4eee-8eee-${String(++k).padStart(12, '0')}`;
const Z = (hh, mm = 0) => `2026-12-03T${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}:00.000Z`;   // 04:00Z = 09:00 in Pakistan (+5)

describe('attendance, work status and reports', () => {
  let T; let store; let astore; let att; let auth; let d; let acts; let tok; let who;
  const call = (t, method, p, body) => d.dispatch({ method, path: p, body, headers: { authorization: `Bearer ${t}`, 'x-forwarded-proto': 'https' }, ip: '1.1.1.1' });
  const login = async (u, n) => (await auth.login({ username: u, password: 'Correct-Pass-1', device: { id: dev(n) } })).accessToken;
  const ev = (type, at) => ({ id: id(), type, at }); const sg = (state, a, b, module) => ({ id: id(), state, startAt: a, endAt: b, module });

  beforeEach(async () => {
    k = 0; T = Date.parse('2026-12-03T12:30:00Z');          // 17:30 in Pakistan
    store = createMemoryStore(); astore = createMemoryAttendanceStore({ now: () => T }); acts = createMemoryActivityStore({ now: () => T });
    auth = createAuthService({ store, now: () => T, config: { jwtSecret: 'att'.repeat(12), hashParams: FAST } });
    att = createAttendanceService({ store: astore, users: store, activityStore: acts, auth, now: () => T });
    d = createDispatcher({ auth, store, config: { requireHttps: true }, attendance: att, now: () => T });
    const roles = await seedRoles(store); const mk = (u, r) => store.createUser({ username: u, fullName: u[0].toUpperCase() + u.slice(1), roleId: roles[r], passwordHash: hashPassword('Correct-Pass-1', FAST) });
    await mk('owner', 'Owner'); await mk('manager', 'Manager'); await mk('officer', 'Booking Officer'); await mk('sara', 'Booking Officer');
    tok = { owner: await login('owner', 1), manager: await login('manager', 2), officer: await login('officer', 3), sara: await login('sara', 4) };
    who = {}; for (const n of Object.keys(tok)) who[n] = (await auth.authenticate(tok[n])).userId;
  });

  async function officerDay() {      // 09:05 in, 5h20 active, 70 min idle, 60 break, 30 min no record, 17:00 out
    await call(tok.officer, 'POST', '/api/attendance/events', { events: [ev('login', Z(4, 5)), ev('logout', Z(12, 0))] });
    return call(tok.officer, 'POST', '/api/attendance/segments', { segments: [sg('active', Z(4, 5), Z(7, 25), 'bookings'), sg('idle', Z(7, 25), Z(8, 35)), sg('break', Z(8, 35), Z(9, 35)), sg('active', Z(9, 35), Z(11, 30), 'payments')] });
  }

  it('daily report for the spec example: the four measures are separate and add up to the session', async () => {
    await officerDay();
    const r = await call(tok.manager, 'POST', '/api/attendance/report', { from: '2026-12-03', to: '2026-12-03', userId: who.officer });
    expect(r.status).toBe(200); const row = r.body.rows[0]; const M = 60000;
    expect(row).toMatchObject({ date: '2026-12-03', name: 'Officer', firstLogin: Z(4, 5), lastLogout: Z(12, 0), lateMinutes: 0, earlyMinutes: 0, endedWithoutLogout: false });
    expect(row.sessionMs).toBe(475 * M); expect(row.activeMs).toBe((200 + 115) * M); expect(row.idleMs).toBe(70 * M); expect(row.breakMs).toBe(60 * M); expect(row.disconnectedMs).toBe(30 * M);   // 11:30-12:00 has no record: never guessed to be work
    expect(row.activeMs + row.idleMs + row.breakMs + row.lockedMs + row.disconnectedMs).toBe(row.sessionMs);
    expect(row.byModule).toEqual({ bookings: 200 * M, payments: 115 * M });
    expect(r.body.totals.activeMs).toBe(row.activeMs);
  });

  it('re-sending the same records (offline retry) changes nothing', async () => {
    const segs = [sg('active', Z(4, 5), Z(5, 5), 'bookings')];
    await call(tok.officer, 'POST', '/api/attendance/events', { events: [ev('login', Z(4, 5))] });
    await call(tok.officer, 'POST', '/api/attendance/segments', { segments: segs });
    const again = await call(tok.officer, 'POST', '/api/attendance/segments', { segments: segs });
    expect(again.body.results[0].status).toBe('duplicate'); expect(again.body.recorded).toBe(0);
    const r = await call(tok.officer, 'POST', '/api/attendance/report', { from: '2026-12-03', to: '2026-12-03' });
    expect(r.body.rows[0].activeMs).toBe(3600000);
  });

  it('late arrival respects the grace period and early departure is judged only when they really logged out', async () => {
    await call(tok.officer, 'POST', '/api/attendance/events', { events: [ev('login', Z(4, 25)), ev('logout', Z(11, 30))] });
    await call(tok.sara, 'POST', '/api/attendance/events', { events: [ev('login', Z(4, 8))] });                       // never logged out
    await call(tok.sara, 'POST', '/api/attendance/segments', { segments: [sg('active', Z(4, 8), Z(6, 0), 'leads')] });
    const r = (await call(tok.owner, 'POST', '/api/attendance/report', { from: '2026-12-03', to: '2026-12-03' })).body.rows;
    expect(r.find((x) => x.name === 'Officer')).toMatchObject({ lateMinutes: 15, earlyMinutes: 30 });
    expect(r.find((x) => x.name === 'Sara')).toMatchObject({ lateMinutes: 0, earlyMinutes: 0, endedWithoutLogout: true });
    expect(r.find((x) => x.name === 'Sara').sessionMs).toBe(112 * 60000);       // ends at the last record, not stretched to "now"
  });

  it('the owner can change working hours and the grace period; the report then follows', async () => {
    expect((await call(tok.manager, 'POST', '/api/attendance/settings', { graceMinutes: 30 })).status).toBe(403);
    expect((await call(tok.owner, 'POST', '/api/attendance/settings', { workStart: '25:00' })).status).toBe(400);
    expect((await call(tok.owner, 'POST', '/api/attendance/settings', { graceMinutes: 30, workStart: '09:00', workEnd: '17:00' })).body.graceMinutes).toBe(30);
    await call(tok.officer, 'POST', '/api/attendance/events', { events: [ev('login', Z(4, 25)), ev('logout', Z(12, 0))] });
    expect((await call(tok.officer, 'POST', '/api/attendance/report', { from: '2026-12-03', to: '2026-12-03' })).body.rows[0].lateMinutes).toBe(0);
    expect((await call(tok.officer, 'GET', '/api/attendance/settings')).body.graceMinutes).toBe(30);
    expect((await store.listAudit()).map((a) => a.action)).toContain('attendance.settings_changed');
  });

  it('live status: fresh heartbeats show the real state; a stopped heartbeat is "offline / disconnected", never "powered off"', async () => {
    await call(tok.officer, 'POST', '/api/attendance/events', { events: [ev('login', Z(4, 5))] });
    await call(tok.officer, 'POST', '/api/attendance/heartbeat', { state: 'active', module: 'bookings', lastInputAt: Z(12, 29) });
    await call(tok.sara, 'POST', '/api/attendance/heartbeat', { state: 'locked' });
    let live; const refresh = async () => { live = (await call(tok.manager, 'GET', '/api/attendance/live')).body; }; const row = (n) => live.rows.find((r) => r.name === n);
    await refresh();
    expect(row('Officer')).toMatchObject({ status: 'active', deviceStatus: 'connected', lastActivityAt: Z(12, 29) }); expect(row('Sara')).toMatchObject({ status: 'locked', deviceStatus: 'locked_or_sleeping' });
    expect(row('Owner')).toMatchObject({ status: 'offline', deviceStatus: 'never_seen' });
    T += 5 * 60000;                                               // five minutes with no heartbeat
    tok.manager = await login('manager', 2); await refresh();
    expect(row('Officer')).toMatchObject({ status: 'offline', deviceStatus: 'disconnected' }); expect(JSON.stringify(live)).not.toMatch(/powered|off_pc|shutdown/i);
    await call(tok.sara, 'POST', '/api/attendance/heartbeat', { state: 'break' }); await refresh();
    expect(row('Sara').status).toBe('on_break');
    await call(tok.sara, 'POST', '/api/attendance/heartbeat', { state: 'idle' }); await refresh(); expect(row('Sara').status).toBe('idle');
    await call(tok.sara, 'POST', '/api/attendance/events', { events: [ev('logout', new Date(T).toISOString())] }); await refresh();
    expect(row('Sara')).toMatchObject({ status: 'offline', deviceStatus: 'signed_out' });
    expect(live.cards.totalStaff).toBe(4);
  });

  it('live cards add up and include today\'s completed activities and last sync', async () => {
    await officerDay();
    await acts.appendEvents([1, 2, 3].map((n) => ({ id: `ffffffff-ffff-4fff-8fff-00000000000${n}`, userId: who.officer, userName: 'Officer', action: 'booking.created', module: 'bookings', recordRef: `BK-${n}`, prevValue: null, newValue: null, origin: 'online', success: true, occurredAt: Z(6, n) })));
    await call(tok.officer, 'POST', '/api/attendance/heartbeat', { state: 'idle', lastSyncAt: Z(12, 20) });
    const live = (await call(tok.owner, 'GET', '/api/attendance/live')).body; const o = live.rows.find((r) => r.name === 'Officer');
    expect(o.completedActivities).toBe(3); expect(o.lastSyncAt).toBe(Z(12, 20)); expect(o.loginAt).toBe(Z(4, 5)); expect(o.idleMs).toBe(70 * 60000);
    expect(live.cards).toMatchObject({ totalStaff: 4, idle: 1, offline: 3, completedActivities: 3 }); expect(live.cards.activeMs).toBe(315 * 60000);
  });

  it('who may see what: staff only their own report; no live board or settings changes; manager sees everyone', async () => {
    await officerDay();
    expect((await call(tok.sara, 'POST', '/api/attendance/report', { from: '2026-12-03', to: '2026-12-03', userId: who.officer })).status).toBe(403);
    expect((await call(tok.officer, 'POST', '/api/attendance/report', { from: '2026-12-03', to: '2026-12-03' })).body.rows).toHaveLength(1);
    expect((await call(tok.sara, 'POST', '/api/attendance/report', { from: '2026-12-03', to: '2026-12-03' })).body.rows).toHaveLength(0);
    expect((await call(tok.sara, 'GET', '/api/attendance/live')).status).toBe(403);
    await call(tok.manager, 'POST', '/api/attendance/report', { from: '2026-12-03', to: '2026-12-03' });
    expect((await store.listAudit()).map((a) => a.action)).toContain('attendance.report_viewed');
  });

  it('what a device may claim: person/device come from the session; future, ancient and nonsense records are refused one by one', async () => {
    const r = await call(tok.officer, 'POST', '/api/attendance/events', { events: [{ ...ev('login', Z(4, 5)), userId: who.owner, deviceId: dev(9) }, ev('login', Z(20, 0)), ev('login', '2026-01-01T00:00:00.000Z'), ev('teleport', Z(4, 5)), { id: 'x', type: 'login', at: Z(4, 5) }] });
    expect(r.body.recorded).toBe(1); expect(r.body.results.filter((x) => x.status === 'rejected')).toHaveLength(4);
    const [e] = await astore.listEvents({}); expect(e.userId).toBe(who.officer); expect(e.deviceId).toBe(dev(3));
    const s = await call(tok.officer, 'POST', '/api/attendance/segments', { segments: [sg('active', Z(5), Z(4)), sg('active', Z(1), Z(20)), sg('dancing', Z(4), Z(5)), sg('active', Z(4), Z(5), 'bad module!')] });
    expect(s.body.recorded).toBe(0); expect(s.body.results.every((x) => x.status === 'rejected')).toBe(true);
    expect((await call(tok.officer, 'POST', '/api/attendance/heartbeat', { state: 'powered_off' })).status).toBe(400);
  });

  it('an offline day uploaded days later keeps its original times and the server\'s receive time separately', async () => {
    T = Date.parse('2026-12-08T10:00:00Z'); tok.officer = await login('officer', 3);
    await call(tok.officer, 'POST', '/api/attendance/events', { events: [ev('login', Z(4, 5)), ev('logout', Z(12, 0))] });
    const [e] = await astore.listEvents({}); expect(e.at).toBe(Z(4, 5)); expect(e.recordedAt).toBe('2026-12-08T10:00:00.000Z');
  });

  it('report inputs are validated (dates, order, size of range)', async () => {
    for (const body of [{}, { from: 'x', to: 'y' }, { from: '2026-12-05', to: '2026-12-01' }, { from: '2026-01-01', to: '2026-12-31' }]) expect((await call(tok.owner, 'POST', '/api/attendance/report', body)).status).toBe(400);
  });

  it('every attendance endpoint needs a signed-in person, and heartbeats are rate limited', async () => {
    for (const [m, p] of [['POST', '/api/attendance/events'], ['POST', '/api/attendance/segments'], ['POST', '/api/attendance/heartbeat'], ['GET', '/api/attendance/live'], ['POST', '/api/attendance/report'], ['GET', '/api/attendance/settings'], ['POST', '/api/attendance/settings']])
      expect((await d.dispatch({ method: m, path: p, body: {}, headers: { 'x-forwarded-proto': 'https' }, ip: '3.3.3.3' })).status).toBe(401);
    let last; for (let i = 0; i < 25; i++) last = await call(tok.officer, 'POST', '/api/attendance/heartbeat', { state: 'active' });
    expect(last.status).toBe(429);
  });

  it('server.js really connects the attendance service', () => {
    const src = fs.readFileSync(path.join(__dirname, '../../server.js'), 'utf8');
    for (const n of ['createPgAttendanceStore', 'createAttendanceService', 'activity, attendance']) expect(src.includes(n)).toBe(true);
  });
});
