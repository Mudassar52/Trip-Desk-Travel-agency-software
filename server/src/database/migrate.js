const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

/**
 * Forward-only SQL migrations. Each file runs once, in its own transaction, in name order.
 * - the checksum of every applied file is stored; if a file is edited later the run STOPS (never silently re-shape a production database);
 * - a session-level advisory lock stops two deploys from migrating at the same moment;
 * - rollback strategy: migrations are never edited or reversed in place - a mistake is fixed by a new migration, and a bad deploy is undone by
 *   restoring the backup taken before it (see docs). `client` is any object with query(text, params).
 */
const LOCK_KEY = 7301001;
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');

async function migrate({ client, dir, log = () => {} }) {
  const files = fs.readdirSync(dir).filter((f) => /^\d+_.+\.sql$/.test(f)).sort();
  await client.query('SELECT pg_advisory_lock($1)', [LOCK_KEY]);
  try {
    await client.query('CREATE TABLE IF NOT EXISTS schema_migrations (version text PRIMARY KEY, checksum text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())');
    const done = new Map((await client.query('SELECT version, checksum FROM schema_migrations')).rows.map((r) => [r.version, r.checksum]));
    const applied = [];
    for (const f of files) {
      const sql = fs.readFileSync(path.join(dir, f), 'utf8');
      const sum = sha(sql);
      if (done.has(f)) {
        if (done.get(f) !== sum) throw new Error(`Migration ${f} was modified after it was applied. Add a new migration instead of editing an old one.`);
        continue;
      }
      await client.query('BEGIN');
      try {
        await client.query(sql);
        await client.query('INSERT INTO schema_migrations (version, checksum) VALUES ($1, $2)', [f, sum]);
        await client.query('COMMIT');
      } catch (e) { await client.query('ROLLBACK'); throw new Error(`Migration ${f} failed and was rolled back: ${e.message}`); }
      applied.push(f); log(`applied ${f}`);
    }
    return { applied, total: files.length };
  } finally { await client.query('SELECT pg_advisory_unlock($1)', [LOCK_KEY]); }
}
module.exports = { migrate, LOCK_KEY };
