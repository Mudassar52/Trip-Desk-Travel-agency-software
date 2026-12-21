const { createAttendanceService } = require('../attendance/attendanceService');
const { createMemoryAttendanceStore } = require('../attendance/memoryAttendanceStore');

it('report uses approved times only, and fills a day with no record', async () => {
  const store = createMemoryAttendanceStore();
  const svc = createAttendanceService({ store, users: { listUsers: async () => [{ id: 'a', fullName: 'Ali' }] }, auth: { hasCapability: (p) => !!p.manager }, now: () => Date.parse('2026-12-09T10:00:00Z') });
  const staff = { userId: 'a', fullName: 'Ali' }; const boss = { userId: 'b', manager: true };
  const id = '22222222-2222-4222-8222-222222222222';
  await svc.requestCorrection(staff, { id, day: '2026-12-08', timeIn: '09:30', timeOut: '17:00', reason: 'Power cut' });
  const range = { from: '2026-12-08', to: '2026-12-08', userId: 'a' };
  expect((await svc.report(boss, range)).rows).toHaveLength(0);
  await svc.decideCorrection(boss, { id, approve: true });
  const r = await svc.report(boss, range);
  expect(r.rows[0]).toMatchObject({ corrected: true, lateMinutes: 20, earlyMinutes: 0, activeMs: 0, sessionMs: 7.5 * 3600e3, firstLogin: '2026-12-08T04:30:00.000Z' });
  expect(r.totals.sessionMs).toBe(7.5 * 3600e3);
});
