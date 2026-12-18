const path = require('path');
const { chatStoreContract } = require('./chatStoreContract');
const { createMemoryChatStore } = require('../chat/memoryChatStore');
chatStoreContract('memory', () => createMemoryChatStore());
const URL = process.env.PG_TEST_URL;
if (!URL) { describe('chat store contract: postgres', () => { it('skipped - set PG_TEST_URL', () => { expect(true).toBe(true); }); }); }
else {
  const { createPgChatStore } = require('../chat/pgChatStore'); const { migrate } = require('../database/migrate'); const makePool = require('./disposableDb');
  chatStoreContract('postgres', async () => {
    const pool = await makePool(URL); const c = await pool.connect();
    try { await migrate({ client: c, dir: path.join(__dirname, '../../migrations') }); } finally { c.release(); } return createPgChatStore(pool);
  });
}
