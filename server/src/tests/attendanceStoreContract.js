function attendanceStoreContract(name, make) {
  describe(`attendance store contract: ${name}`, () => {
    let s; const U1 = '11111111-1111-4111-8111-111111111111'; const U2 = '22222222-2222-4222-8222-222222222222'; const D = '33333333-3333-4333-8333-333333333333';
    const id = (n) => `dddddddd-dddd-4ddd-8ddd-${String(n).padStart(12, '0')}`;
    const ev = (n, type, at, u = U1) => ({ id: id(n), userId: u, deviceId: D, type, at });
    const sg = (n, state, a, b, u = U1, module = null) => ({ id: id(n), userId: u, deviceId: D, state, module, startAt: a, endAt: b });
    beforeEach(async () => { s = await make(); });
    it('events: idempotent by id, filtered by person and time, oldest first', async () => {
      expect(await s.appendEvents([ev(1, 'login', '2026-12-03T04:00:00.000Z'), ev(2, 'logout', '2026-12-03T12:00:00.000Z'), ev(3, 'login', '2026-12-03T05:00:00.000Z', U2)])).toEqual({ inserted: 3, duplicates: [] });
      expect(await s.appendEvents([ev(1, 'login', '2026-12-03T04:00:00.000Z')])).toEqual({ inserted: 0, duplicates: [id(1)] });
      expect((await s.listEvents({ userId: U1 })).map((e) => e.type)).toEqual(['login', 'logout']);
      expect((await s.listEvents({ from: '2026-12-03T04:30:00.000Z', to: '2026-12-03T13:00:00.000Z' })).map((e) => e.id)).toEqual([id(3), id(2)]);
      expect((await s.listEvents({}))[0].recordedAt).toBeTruthy();
    });
    it('segments: idempotent, and a range returns every segment that overlaps it', async () => {
      await s.appendSegments([sg(1, 'active', '2026-12-03T04:00:00.000Z', '2026-12-03T05:00:00.000Z', U1, 'bookings'), sg(2, 'idle', '2026-12-03T05:00:00.000Z', '2026-12-03T05:10:00.000Z')]);
      expect((await s.appendSegments([sg(2, 'idle', '2026-12-03T05:00:00.000Z', '2026-12-03T05:10:00.000Z')])).duplicates).toEqual([id(2)]);
      const r = await s.listSegments({ userId: U1, from: '2026-12-03T04:50:00.000Z', to: '2026-12-03T05:05:00.000Z' }); expect(r.map((g) => g.state)).toEqual(['active', 'idle']); expect(r[0].module).toBe('bookings');
      expect(await s.listSegments({ userId: U1, from: '2026-12-03T05:10:00.000Z' })).toEqual([]);
      expect(await s.listSegments({ userId: U2 })).toEqual([]);
    });
    it('presence keeps the latest heartbeat per person and device', async () => {
      await s.upsertPresence({ userId: U1, deviceId: D, state: 'active', module: 'bookings', lastInputAt: '2026-12-03T05:00:00.000Z', lastHeartbeatAt: '2026-12-03T05:00:10.000Z', appVisible: true, lastSyncAt: '2026-12-03T04:59:00.000Z' });
      await s.upsertPresence({ userId: U1, deviceId: D, state: 'idle', module: null, lastInputAt: null, lastHeartbeatAt: '2026-12-03T05:10:00.000Z', appVisible: false });
      const l = await s.listPresence(); expect(l).toHaveLength(1); expect(l[0]).toMatchObject({ state: 'idle', lastHeartbeatAt: '2026-12-03T05:10:00.000Z', appVisible: false });
    });
    it('settings: none at first, then stored and replaced', async () => {
      expect(await s.getSettings()).toBeNull(); await s.setSettings({ workStart: '08:00' }); await s.setSettings({ workStart: '10:00', graceMinutes: 5 });
      expect(await s.getSettings()).toEqual({ workStart: '10:00', graceMinutes: 5 });
    });
  });
}
module.exports = { attendanceStoreContract };
