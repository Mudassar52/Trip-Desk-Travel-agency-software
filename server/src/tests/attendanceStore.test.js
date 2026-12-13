const path = require('path');
const { attendanceStoreContract } = require('./attendanceStoreContract');
const { createMemoryAttendanceStore } = require('../attendance/memoryAttendanceStore');
const { createPgAttendanceStore } = require('../attendance/pgAttendanceStore');
const { migrate } = require('../database/migrate');
attendanceStoreContract('memory', () => createMemoryAttendanceStore());
const URL = process.env.PG_TEST_URL;
if (!URL) { describe('attendance store contract: postgres', () => { it('skipped - set PG_TEST_URL', () => { expect(true).toBe(true); }); }); }
else {
  const { Pool } = require('pg'); let n = 0;
  const fresh = async () => {
    const schema = `t_${process.pid}_${Date.now()}_${n++}`; const admin = new Pool({ connectionString: URL, max: 1 }); await admin.query(`CREATE SCHEMA ${schema}`); await admin.end();
    const pool = new Pool({ connectionString: URL, max: 5, options: `-c search_path=${schema}` }); const c = await pool.connect();
    try { await migrate({ client: c, dir: path.join(__dirname, '../../migrations') }); } finally { c.release(); } return pool;
  };
  attendanceStoreContract('postgres', async () => createPgAttendanceStore(await fresh()));
  describe('attendance history is append-only in PostgreSQL itself', () => {
    it('rejects UPDATE / DELETE / TRUNCATE on events and segments', async () => {
      const pool = await fresh(); const s = createPgAttendanceStore(pool); const U = '11111111-1111-4111-8111-111111111111';
      await s.appendEvents([{ id: 'dddddddd-dddd-4ddd-8ddd-000000000001', userId: U, type: 'login', at: '2026-12-03T04:00:00.000Z' }]);
      await s.appendSegments([{ id: 'dddddddd-dddd-4ddd-8ddd-000000000002', userId: U, state: 'active', startAt: '2026-12-03T04:00:00.000Z', endAt: '2026-12-03T05:00:00.000Z' }]);
      for (const t of ['attendance_events', 'work_segments']) { await expect(pool.query(`UPDATE ${t} SET user_id = user_id`)).rejects.toThrow(/append-only/); await expect(pool.query(`DELETE FROM ${t}`)).rejects.toThrow(/append-only/); await expect(pool.query(`TRUNCATE ${t}`)).rejects.toThrow(/append-only/); }
      await pool.end();
    });
  });
}
