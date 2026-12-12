const { createCorrections, memoryCorrections } = require('../attendance/corrections');
const id = '11111111-1111-4111-8111-111111111111';
const make = () => createCorrections({ store: memoryCorrections(), auth: { hasCapability: (p) => !!p.manager }, audit: () => null, now: () => Date.parse('2026-12-09T10:00:00Z') });
const staff = { userId: 'a', fullName: 'Ali' }; const boss = { userId: 'b', manager: true };
const req = { id, day: '2026-12-08', timeIn: '09:00', timeOut: '17:00', reason: 'Power cut' };

describe('attendance corrections', () => {
  it('request, permissions, single decision', async () => {
    const s = make();
    await s.requestCorrection(staff, req); await s.requestCorrection(staff, req);
    expect((await s.listCorrections(staff)).corrections).toHaveLength(1);
    expect((await s.listCorrections({ userId: 'z' })).corrections).toHaveLength(0);
    await expect(s.decideCorrection(staff, { id, approve: true })).rejects.toThrow(/permission/);
    await expect(s.decideCorrection({ ...staff, manager: true }, { id, approve: true })).rejects.toThrow(/own/);
    expect((await s.decideCorrection(boss, { id, approve: true })).status).toBe('approved');
    await expect(s.decideCorrection(boss, { id, approve: false })).rejects.toThrow(/already/);
  });
  it('rejects bad input', async () => {
    await expect(make().requestCorrection(staff, { ...req, timeOut: '08:00' })).rejects.toThrow(/after/);
    await expect(make().requestCorrection(staff, { ...req, day: '2027-01-01' })).rejects.toThrow(/past/);
  });
});
