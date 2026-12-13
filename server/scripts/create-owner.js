/* One-time: creates the 8 roles and the single Owner account. There is no default account anywhere.
 *   OWNER_USERNAME=ali OWNER_FULL_NAME="Ali Raza" OWNER_PASSWORD='...' DATABASE_URL=... npm run create-owner
 * Prefer typing the password without leaving it in shell history:  read -rs OWNER_PASSWORD; export OWNER_PASSWORD
 * Not run in the development sandbox (needs PostgreSQL). */
const path = require('path');
const { Pool } = require('pg');
const { migrate } = require('../src/database/migrate');
const { createPgStore } = require('../src/database/pgStore');
const { createOwner } = require('../src/services/bootstrap');

(async () => {
  const { DATABASE_URL, OWNER_USERNAME, OWNER_FULL_NAME, OWNER_PASSWORD, DATABASE_SSL } = process.env;
  if (!DATABASE_URL || !OWNER_USERNAME || !OWNER_FULL_NAME || !OWNER_PASSWORD) throw new Error('DATABASE_URL, OWNER_USERNAME, OWNER_FULL_NAME and OWNER_PASSWORD are required.');
  const pool = new Pool({ connectionString: DATABASE_URL, ssl: DATABASE_SSL === 'true' ? { rejectUnauthorized: false } : undefined });
  const client = await pool.connect();
  try { await migrate({ client, dir: path.join(__dirname, '../migrations') }); } finally { client.release(); }
  const store = createPgStore(pool);
  const id = await createOwner(store, { username: OWNER_USERNAME, fullName: OWNER_FULL_NAME, password: OWNER_PASSWORD });
  console.log(`Owner created (${OWNER_USERNAME}, id ${id}). Remove OWNER_PASSWORD from your environment now.`);
  await pool.end();
})().catch((e) => { console.error(e.message); process.exit(1); });
