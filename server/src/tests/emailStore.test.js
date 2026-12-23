const path = require('path'); const { emailStoreContract } = require('./emailStoreContract'); const { createMemoryEmailStore } = require('../email/memoryEmailStore');
emailStoreContract('memory', () => createMemoryEmailStore());
const URL = process.env.PG_TEST_URL;
if (!URL) { describe('email store contract: postgres', () => { it.skip('requires PG_TEST_URL', () => {}); }); }
else {
  const { createPgEmailStore } = require('../email/pgEmailStore'); const { migrate } = require('../database/migrate'); const makePool = require('./disposableDb');
  emailStoreContract('postgres', async () => {
    const pool = await makePool(URL); const c = await pool.connect();
    try { await migrate({ client: c, dir: path.join(__dirname, '../../migrations') }); } finally { c.release(); } return createPgEmailStore(pool);
  });
}
