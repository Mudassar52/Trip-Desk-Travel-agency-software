const path = require('path');
const { chatStoreContract } = require('./chatStoreContract');
const { createMemoryChatStore } = require('../chat/memoryChatStore');
chatStoreContract('memory', () => createMemoryChatStore());
const URL = process.env.PG_TEST_URL;
if (!URL) { describe('chat store contract: postgres', () => { it('skipped - set PG_TEST_URL', () => { expect(true).toBe(true); }); }); }
else {
  const { createPgChatStore } = require('../chat/pgChatStore'); const { migrate } = require('../database/migrate'); const { Pool } = require('pg'); let n = 0;
  chatStoreContract('postgres', async () => {
    const schema = `c_${process.pid}_${Date.now()}_${n++}`; const admin = new Pool({ connectionString: URL, max: 1 }); await admin.query(`CREATE SCHEMA ${schema}`); await admin.end();
    const pool = new Pool({ connectionString: URL, max: 5, options: `-c search_path=${schema}` }); const c = await pool.connect();
    try { await migrate({ client: c, dir: path.join(__dirname, '../../migrations') }); } finally { c.release(); } return createPgChatStore(pool);
  });
}
