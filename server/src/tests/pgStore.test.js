const path = require('node:path');
const { storeContract } = require('./storeContract');
const { createPgStore } = require('../database/pgStore');
const { migrate } = require('../database/migrate');
const url = process.env.PG_TEST_URL;
if (!url) {
  it.skip('PostgreSQL staff, roles, sessions and audit require PG_TEST_URL', () => {});
} else {
  const fresh = require('./disposableDb');
  storeContract('postgres', async () => {
    const pool = await fresh(url);
    const client = await pool.connect();
    try { await migrate({ client, dir: path.join(__dirname, '../../migrations') }); }
    finally { client.release(); }
    return createPgStore(pool);
  });
}
