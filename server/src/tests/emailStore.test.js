const path = require('path'); const { emailStoreContract } = require('./emailStoreContract'); const { createMemoryEmailStore } = require('../email/memoryEmailStore');
emailStoreContract('memory', () => createMemoryEmailStore());
const URL = process.env.PG_TEST_URL;
if (!URL) { describe('email store contract: postgres', () => { it('skipped - set PG_TEST_URL', () => { expect(true).toBe(true); }); }); }
else {
  const { createPgEmailStore } = require('../email/pgEmailStore'); const { migrate } = require('../database/migrate'); const { Pool } = require('pg'); let n = 0;
  emailStoreContract('postgres', async () => {
    const schema = `e_${process.pid}_${Date.now()}_${n++}`; const admin = new Pool({ connectionString: URL, max: 1 }); await admin.query(`CREATE SCHEMA ${schema}`); await admin.end();
    const pool = new Pool({ connectionString: URL, max: 5, options: `-c search_path=${schema}` }); const c = await pool.connect();
    try { await migrate({ client: c, dir: path.join(__dirname, '../../migrations') }); } finally { c.release(); } return createPgEmailStore(pool);
  });
}
