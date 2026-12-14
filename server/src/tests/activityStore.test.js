const path = require('path');
const { activityStoreContract } = require('./activityStoreContract');
const { createMemoryActivityStore } = require('../activity/memoryActivityStore');
const { createPgActivityStore } = require('../activity/pgActivityStore');
const { migrate } = require('../database/migrate');

activityStoreContract('memory', () => createMemoryActivityStore());

const URL = process.env.PG_TEST_URL;
if (!URL) {
  describe('activity store contract: postgres', () => { it('skipped - set PG_TEST_URL to run it', () => { expect(true).toBe(true); }); });
} else {
  const makePool = require('./disposableDb');
  const fresh = async () => {
    const pool = await makePool(URL);
    const client = await pool.connect(); try { await migrate({ client, dir: path.join(__dirname, '../../migrations') }); } finally { client.release(); }
    return pool;
  };
  activityStoreContract('postgres', async () => createPgActivityStore(await fresh()));
  describe('activity log is append-only in PostgreSQL itself', () => {
    const E = { id: 'bbbbbbbb-bbbb-4bbb-8bbb-000000000001', userId: '11111111-1111-4111-8111-111111111111', userName: 'Ali', action: 'booking.created', module: 'bookings', recordRef: 'BK-1', prevValue: null, newValue: null, origin: 'online', success: true, occurredAt: '2026-12-01T09:00:00.000Z' };
    it('rejects UPDATE, DELETE and TRUNCATE issued directly against the table', async () => {
      const pool = await fresh(); const s = createPgActivityStore(pool); await s.appendEvents([E]);
      await expect(pool.query("UPDATE activity_log SET action = 'x'")).rejects.toThrow(/append-only/);
      await expect(pool.query('DELETE FROM activity_log')).rejects.toThrow(/append-only/);
      await expect(pool.query('TRUNCATE activity_log')).rejects.toThrow(/append-only/);
      expect((await s.listEvents({})).events).toHaveLength(1);
      await pool.end();
    });
  });
}
