const fs = require('fs'); const path = require('path'); const childProcess = require('child_process');

/**
 * Backup before the database is changed.
 *  - `pg_dump` (custom format) is run, the file is then checked with `pg_restore --list`, and only a file that passes counts as a backup;
 *  - the connection password is passed through the environment, never on the command line (where other programs on the machine could read it);
 *  - the guard refuses to apply pending migrations to a database that already holds data unless a verified backup was just taken, or the operator has
 *    explicitly said (ALLOW_MIGRATE_WITHOUT_BACKUP=true) that a backup was made another way (e.g. the hosting provider's snapshot).
 */
function run(cmd, args, env, spawnImpl = childProcess.spawn) {
  return new Promise((resolve) => {
    let err = ''; let out = ''; let p;
    try { p = spawnImpl(cmd, args, { env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] }); } catch (e) { return resolve({ code: -1, err: e.message, out }); }
    p.stdout && p.stdout.on('data', (d) => { out += d; }); p.stderr && p.stderr.on('data', (d) => { err += d; });
    p.on('error', (e) => resolve({ code: -1, err: e.code === 'ENOENT' ? `${cmd} is not installed on this machine` : e.message, out })); p.on('close', (code) => resolve({ code, err: err.trim(), out }));
  });
}
function connectionEnv(url) { const u = new URL(url); return { env: { PGHOST: u.hostname, PGPORT: u.port || '5432', PGUSER: decodeURIComponent(u.username), PGPASSWORD: decodeURIComponent(u.password), PGSSLMODE: process.env.DATABASE_SSL === 'true' ? 'verify-full' : /localhost|127\.0\.0\.1/.test(u.hostname) ? 'prefer' : 'require' }, dbname: decodeURIComponent(u.pathname.slice(1)) }; }
const stamp = (d) => d.toISOString().replace(/[-:]/g, '').replace(/\..*/, '').replace('T', '-');

async function backupDatabase({ url, dir, now = () => new Date(), spawnImpl, fsImpl = fs }) {
  fsImpl.mkdirSync(dir, { recursive: true }); const file = path.join(dir, `erp-${stamp(now())}.dump`); const { env, dbname } = connectionEnv(url);
  const d = await run('pg_dump', ['--format=custom', '--no-owner', `--file=${file}`, dbname], env, spawnImpl); if (d.code !== 0) { try { fsImpl.rmSync(file, { force: true }); } catch (_) { /* nothing was written */ } throw new Error(`The backup could not be made: ${d.err || 'pg_dump failed'}`); }
  const size = fsImpl.statSync(file).size; if (!size) throw new Error('The backup file is empty.');
  const v = await run('pg_restore', ['--list', file], env, spawnImpl); if (v.code !== 0 || !/;/.test(v.out)) { throw new Error(`The backup was written but did not pass its check: ${v.err || 'unreadable'}`); }
  try { fsImpl.chmodSync(file, 0o600); } catch (_) { /* not supported on this system */ }
  return { file, bytes: size, verified: true };
}

async function pendingMigrations({ client, dir }) {
  const files = fs.readdirSync(dir).filter((f) => /^\d+_.+\.sql$/.test(f)).sort();
  const has = (await client.query("SELECT to_regclass('schema_migrations') AS t")).rows[0].t; if (!has) return { pending: files, hasData: false };
  const done = new Set((await client.query('SELECT version FROM schema_migrations')).rows.map((r) => r.version));
  return { pending: files.filter((f) => !done.has(f)), hasData: done.size > 0 };
}

/** -> { backup: null | {file, bytes}, skipped: reason } ; throws when it is not safe to continue. */
async function guardMigrations({ client, dir, url, backupDir, enabled, allowWithoutBackup, log = () => {}, spawnImpl, now }) {
  const { pending, hasData } = await pendingMigrations({ client, dir });
  if (!pending.length) return { backup: null, skipped: 'nothing to apply' }; if (!hasData) return { backup: null, skipped: 'new database' };
  if (!enabled) return { backup: null, skipped: 'backups before migration are switched off' };
  try { const b = await backupDatabase({ url, dir: backupDir, spawnImpl, now }); log(`backup before migration: ${b.file} (${b.bytes} bytes, verified)`); return { backup: b, skipped: null }; }
  catch (e) {
    if (allowWithoutBackup) { log(`WARNING: ${e.message} - continuing because ALLOW_MIGRATE_WITHOUT_BACKUP=true (make sure you have a recent backup from your database provider).`); return { backup: null, skipped: 'allowed without backup' }; }
    throw new Error(`Refusing to change a database that holds data without a backup. ${e.message}. Make a backup (npm run backup, or your provider's snapshot) and then set ALLOW_MIGRATE_WITHOUT_BACKUP=true for this deploy.`);
  }
}
module.exports = { backupDatabase, pendingMigrations, guardMigrations, connectionEnv, run };
