const { mergeIntervals, sessionsFromEvents, breakdown, localDay, localDate, lateness, validateSettings, DEFAULTS } = require('../attendance/attendanceCore');
const M = 60000; const H = 60 * M;
const seg = (state, s, e, o = {}) => ({ state, startAt: s * M, endAt: e * M, deviceId: 'A', ...o });

describe('attendance arithmetic', () => {
  it('merges overlapping and touching intervals and ignores empty ones', () => {
    expect(mergeIntervals([[5, 9], [0, 3], [3, 4], [8, 12], [20, 20]])).toEqual([[0, 4], [5, 12]]);
  });
  it('the spec example: 9-17 session = active + idle + break + disconnected, and they add up exactly', () => {
    const sessions = [[0, 480 * M]];
    const segments = [seg('active', 0, 200), seg('idle', 200, 270), seg('break', 270, 330), seg('active', 330, 450)];   // 450-480 has no record
    const r = breakdown({ sessions, segments, from: 0, to: 1000 * M });
    expect(r).toMatchObject({ sessionMs: 480 * M, activeMs: 320 * M, idleMs: 70 * M, breakMs: 60 * M, disconnectedMs: 30 * M, lockedMs: 0 });
    expect(r.activeMs + r.idleMs + r.breakMs + r.lockedMs + r.disconnectedMs).toBe(r.sessionMs);
  });
  it('two computers at once never double count: overlapping records are counted once, the stronger state wins', () => {
    const r = breakdown({ sessions: [[0, 100 * M], [20 * M, 120 * M]], segments: [seg('active', 0, 60), seg('active', 30, 90, { deviceId: 'B', module: 'x' }), seg('idle', 50, 100, { deviceId: 'B' })], from: 0, to: 200 * M });
    expect(r.sessionMs).toBe(120 * M); expect(r.activeMs).toBe(90 * M); expect(r.idleMs).toBe(10 * M); expect(r.disconnectedMs).toBe(20 * M);
  });
  it('time outside a login session is never counted, even if a record exists there', () => {
    const r = breakdown({ sessions: [[10 * M, 20 * M]], segments: [seg('active', 0, 30)], from: 0, to: 60 * M });
    expect(r.activeMs).toBe(10 * M); expect(r.sessionMs).toBe(10 * M);
  });
  it('clips to the requested day and attributes active time to modules', () => {
    const r = breakdown({ sessions: [[0, 200 * M]], segments: [seg('active', 0, 40, { module: 'bookings' }), seg('active', 40, 100, { module: 'payments' }), seg('active', 100, 150, { module: 'bookings' })], from: 30 * M, to: 120 * M });
    expect(r.byModule).toEqual({ bookings: 10 * M + 20 * M, payments: 60 * M }); expect(r.activeMs).toBe(90 * M);
  });
  it('sessions: login/logout pairs per device; a login with no logout ends at the last record, not "now"', () => {
    const ev = [{ type: 'login', at: 0, deviceId: 'A' }, { type: 'logout', at: 60 * M, deviceId: 'A' }, { type: 'login', at: 100 * M, deviceId: 'A' }];
    const r = sessionsFromEvents(ev, [seg('active', 100, 130)], 10 * H);
    expect(r.sessions).toEqual([[0, 60 * M], [100 * M, 130 * M]]); expect(r.unclosed).toEqual([100 * M]);
  });
  it('local day follows the agency offset (Pakistan +5h) and lateness uses grace', () => {
    const t = Date.parse('2026-12-03T22:30:00Z');      // 03:30 on 4 Dec in Pakistan
    expect(localDate(t, 300)).toBe('2026-12-04');
    const [s, e] = localDay(t, 300); expect(new Date(s).toISOString()).toBe('2026-12-03T19:00:00.000Z'); expect(e - s).toBe(86400000);
    const dayStart = s; const st = { ...DEFAULTS };
    expect(lateness({ firstLogin: dayStart + (9 * 60 + 10) * M, lastLogout: dayStart + 17 * H, dayStart, settings: st })).toEqual({ lateMinutes: 0, earlyMinutes: 0 });
    expect(lateness({ firstLogin: dayStart + (9 * 60 + 25) * M, lastLogout: dayStart + (16 * 60 + 30) * M, dayStart, settings: st })).toEqual({ lateMinutes: 15, earlyMinutes: 30 });
    expect(lateness({ firstLogin: dayStart + 9 * H, lastLogout: null, dayStart, settings: st, unclosed: true }).earlyMinutes).toBe(0);
  });
  it('settings are validated and defaulted', () => {
    expect(validateSettings({})).toEqual(DEFAULTS);
    expect(() => validateSettings({ workStart: '25:00' })).toThrow(/Working hours/);
    expect(() => validateSettings({ workStart: '18:00', workEnd: '09:00' })).toThrow(/after/);
    expect(() => validateSettings({ idleThresholdMinutes: 0 })).toThrow(/idleThreshold/);
    expect(validateSettings({ idleThresholdMinutes: 15 }).idleThresholdMinutes).toBe(15);
  });
});
