/** Behaviour every activity/notification store must have. Run on the memory store always and on PostgreSQL when PG_TEST_URL is set. */
function activityStoreContract(name, make) {
  describe(`activity store contract: ${name}`, () => {
    let s;
    const U1 = '11111111-1111-4111-8111-111111111111'; const U2 = '22222222-2222-4222-8222-222222222222';
    const id = (n) => `aaaaaaaa-aaaa-4aaa-8aaa-${String(n).padStart(12, '0')}`;
    const ev = (n, o = {}) => ({ id: id(n), userId: U1, userName: 'Ali', action: 'booking.created', module: 'bookings', recordRef: `BK-${n}`, prevValue: null, newValue: { n }, deviceId: null, origin: 'online', success: true, occurredAt: `2026-12-01T0${n}:00:00.000Z`, ...o });
    beforeEach(async () => { s = await make(); });

    it('stores events and lists newest first; a repeated event id is a duplicate, never a second row', async () => {
      expect(await s.appendEvents([ev(1), ev(2)])).toEqual({ inserted: 2, duplicates: [] });
      expect(await s.appendEvents([ev(2), ev(3)])).toEqual({ inserted: 1, duplicates: [id(2)] });
      const r = await s.listEvents({});
      expect(r.events.map((e) => e.recordRef)).toEqual(['BK-3', 'BK-2', 'BK-1']);
      expect(r.events[0].newValue).toEqual({ n: 3 }); expect(r.events[0].syncStatus).toBe('synced'); expect(r.events[0].recordedAt).toBeTruthy();
    });
    it('keeps the device time (occurredAt) separate from the server time (recordedAt)', async () => {
      await s.appendEvents([ev(1, { origin: 'offline', occurredAt: '2026-11-20T08:00:00.000Z' })]);
      const [e] = (await s.listEvents({})).events;
      expect(e.occurredAt).toBe('2026-11-20T08:00:00.000Z'); expect(e.origin).toBe('offline'); expect(e.recordedAt).not.toBe(e.occurredAt);
    });
    it('filters by person, module, action, result and date range, and pages with a cursor', async () => {
      await s.appendEvents([ev(1), ev(2, { userId: U2, userName: 'Sara', module: 'payments', action: 'payment.received' }), ev(3, { success: false }), ev(4)]);
      expect((await s.listEvents({ userId: U2 })).events.map((e) => e.recordRef)).toEqual(['BK-2']);
      expect((await s.listEvents({ module: 'bookings' })).events).toHaveLength(3);
      expect((await s.listEvents({ action: 'payment.received' })).events).toHaveLength(1);
      expect((await s.listEvents({ success: false })).events.map((e) => e.recordRef)).toEqual(['BK-3']);
      expect((await s.listEvents({ from: '2026-12-01T02:00:00.000Z', to: '2026-12-01T04:00:00.000Z' })).events.map((e) => e.recordRef)).toEqual(['BK-3', 'BK-2']);
      expect((await s.listEvents({limit:1,offset:2})).events[0].recordRef).toBe('BK-2');
      const p1 = await s.listEvents({ limit: 3 }); expect(p1.events).toHaveLength(3); expect(p1.nextBefore).not.toBeNull();
      const p2 = await s.listEvents({ limit: 3, before: p1.nextBefore }); expect(p2.events.map((e) => e.recordRef)).toEqual(['BK-1']); expect(p2.nextBefore).toBeNull();
    });
    it('summarises by person, module and action, with failed and offline counts', async () => {
      await s.appendEvents([ev(1), ev(2, { userId: U2, userName: 'Sara', module: 'payments', action: 'payment.received', origin: 'offline' }), ev(3, { success: false }), ev(4)]);
      const r = await s.summary({});
      expect(r.total).toBe(4); expect(r.failed).toBe(1); expect(r.offlineOrigin).toBe(1);
      expect(r.byUser).toEqual([{ userId: U1, userName: 'Ali', count: 3, failed: 1 }, { userId: U2, userName: 'Sara', count: 1, failed: 0 }]);
      expect(r.byModule).toEqual([{ module: 'bookings', count: 3 }, { module: 'payments', count: 1 }]);
      expect((await s.summary({ userId: U2 })).total).toBe(1);
    });
    it('retention removes only rows older than the cut-off', async () => {
      await s.appendEvents([ev(1, { occurredAt: '2026-01-01T00:00:00.000Z' }), ev(2, { occurredAt: '2026-12-01T00:00:00.000Z' })]);
      expect(await s.pruneBefore('2026-06-01T00:00:00.000Z')).toBe(1);
      expect((await s.listEvents({})).events.map((e) => e.recordRef)).toEqual(['BK-2']);
    });

    const note = (n, o = {}) => ({ id: id(100 + n), userId: U1, type: 'chat_message', title: `T${n}`, body: '', ref: { module: 'bookings', id: 'BK-1' }, dedupeKey: null, createdAt: `2026-12-01T0${n}:00:00.000Z`, ...o });
    it('notifications: private to the recipient, newest first, unread count, mark one / all read', async () => {
      expect(await s.addNotification(note(1))).toBe(true); await s.addNotification(note(2)); await s.addNotification(note(3, { userId: U2 }));
      expect((await s.listNotifications(U1)).notifications.map((n) => n.title)).toEqual(['T2', 'T1']);
      expect(await s.unreadCount(U1)).toBe(2); expect(await s.unreadCount(U2)).toBe(1);
      expect(await s.markRead(U1, [id(101), id(103)], '2026-12-02T00:00:00.000Z')).toBe(1);   // id(103) belongs to U2: untouched
      expect(await s.unreadCount(U2)).toBe(1); expect((await s.listNotifications(U1, { unreadOnly: true })).notifications.map((n) => n.title)).toEqual(['T2']);
      expect((await s.listNotifications(U1)).notifications.find((n) => n.title === 'T1').readAt).toBe('2026-12-02T00:00:00.000Z');
      expect(await s.markAllRead(U1, '2026-12-02T01:00:00.000Z')).toBe(1); expect(await s.unreadCount(U1)).toBe(0);
      expect(await s.markRead(U1, [], 'x')).toBe(0);
    });
    it('notifications: everything about one thing (e.g. one conversation) can be marked read at once, for one person only', async () => {
      await s.addNotification(note(1, { type: 'chat_message', ref: { module: 'chat', id: 'conv-1' } })); await s.addNotification(note(2, { type: 'chat_message', ref: { module: 'chat', id: 'conv-1' } })); await s.addNotification(note(3, { type: 'chat_message', ref: { module: 'chat', id: 'conv-2' } }));
      await s.addNotification(note(4, { type: 'booking_new', ref: { module: 'chat', id: 'conv-1' } })); await s.addNotification(note(5, { type: 'chat_message', ref: { module: 'chat', id: 'conv-1' }, userId: U2 }));
      expect(await s.markReadWhere(U1, { type: 'chat_message', refModule: 'chat', refId: 'conv-1' }, '2026-12-02T00:00:00.000Z')).toBe(2); expect(await s.unreadCount(U1)).toBe(2); expect(await s.unreadCount(U2)).toBe(1);
      expect(await s.markReadWhere(U1, { type: 'chat_message', refModule: 'chat', refId: 'conv-1' }, '2026-12-02T00:00:00.000Z')).toBe(0);
    });
    it('notifications: the same dedupe key for the same person is stored once', async () => {
      expect(await s.addNotification(note(1, { dedupeKey: 'k' }))).toBe(true);
      expect(await s.addNotification(note(2, { dedupeKey: 'k' }))).toBe(false);
      expect(await s.addNotification(note(3, { dedupeKey: 'k', userId: U2 }))).toBe(true);
      expect(await s.unreadCount(U1)).toBe(1);
    });
  });
}
module.exports = { activityStoreContract };
