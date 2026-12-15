const path = require('path');
const { documentStoreContract } = require('./documentStoreContract');
const { createMemoryDocumentStore } = require('../documents/memoryDocumentStore');
documentStoreContract('memory', () => createMemoryDocumentStore());
const URL = process.env.PG_TEST_URL;
if (!URL) { describe('document store contract: postgres', () => { it('skipped - set PG_TEST_URL', () => { expect(true).toBe(true); }); }); }
else {
  const { createPgDocumentStore } = require('../documents/pgDocumentStore'); const { migrate } = require('../database/migrate'); const makePool = require('./disposableDb');
  documentStoreContract('postgres', async () => {
    const pool = await makePool(URL); const c = await pool.connect();
    try { await migrate({ client: c, dir: path.join(__dirname, '../../migrations') }); } finally { c.release(); } return createPgDocumentStore(pool);
  });
}
