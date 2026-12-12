const path = require('path');
const { storeContract } = require('./storeContract');
const { createPgStore } = require('../database/pgStore');
const { migrate } = require('../database/migrate');
const { createPgSyncStore } = require('../sync/pgSyncStore');
const { syncStoreContract } = require('./syncStoreContract');

// Runs the SAME contract against a real PostgreSQL, only when PG_TEST_URL is set (a throw-away database - never your real one):
//   PG_TEST_URL=postgres://user:pass@localhost:5432/travel_erp_test npm test
// Each test gets a fresh schema, so tests never see each other's rows.
const URL = process.env.PG_TEST_URL;
if (!URL) {
  describe('store contract: postgres', () => { it('skipped - set PG_TEST_URL to run the PostgreSQL contract tests', () => { expect(true).toBe(true); }); });
} else {
  const { Pool } = require('pg');
  let n = 0;
  storeContract('postgres', async () => {
    const schema = `t_${process.pid}_${Date.now()}_${n++}`;
    const admin = new Pool({ connectionString: URL, max: 1 });
    await admin.query(`CREATE SCHEMA ${schema}`); await admin.end();
    const pool = new Pool({ connectionString: URL, max: 5, options: `-c search_path=${schema}` });
    const client = await pool.connect();
    try { await migrate({ client, dir: path.join(__dirname, '../../migrations') }); } finally { client.release(); }
    return createPgStore(pool);
  });
  syncStoreContract('postgres', async () => {
    const schema = `s_${process.pid}_${Date.now()}_${n++}`;
    const admin = new Pool({ connectionString: URL, max: 1 });
    await admin.query(`CREATE SCHEMA ${schema}`); await admin.end();
    const pool = new Pool({ connectionString: URL, max: 8, options: `-c search_path=${schema}` });
    const client = await pool.connect();
    try { await migrate({ client, dir: path.join(__dirname, '../../migrations') }); } finally { client.release(); }
    return createPgSyncStore(pool);
  });
}
