const fs = require('fs'); const os = require('os'); const path = require('path'); const { EventEmitter } = require('events'); const { execFileSync } = require('child_process');
const { backupDatabase, guardMigrations, pendingMigrations } = require('../database/backup');
const DIR = path.join(__dirname, '../../migrations'); const URLX = 'postgres://erp_user:p%40ss%2Fw0rd@db.example.com:5432/erp_prod';

/** A pretend pg_dump / pg_restore. `script(cmd,args)` decides what each does. */
function fakeSpawn(script) {
  const calls = [];
  const fn = (cmd, args, opts) => { calls.push({ cmd, args, env: opts.env }); const p = new EventEmitter(); p.stdout = new EventEmitter(); p.stderr = new EventEmitter();
    setImmediate(() => { const r = script(cmd, args) || {}; if (r.error) return p.emit('error', Object.assign(new Error(r.error), { code: r.errorCode })); if (r.out) p.stdout.emit('data', r.out); if (r.err) p.stderr.emit('data', r.err); p.emit('close', r.code ?? 0); }); return p; };
  fn.calls = calls; return fn;
}
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'bk-'));
const good = (cmd, args) => { if (cmd === 'pg_dump') { fs.writeFileSync(args.find((a) => a.startsWith('--file=')).slice(7), 'PGDMP-bytes'); return {}; } return { out: '; Archive created\n;  TOC Entries: 12\n' }; };

describe('backup before the database is changed', () => {
  it('writes a verified backup; the password is only in the environment, never in the command line', async () => {
    const sp = fakeSpawn(good); const dir = tmp(); const b = await backupDatabase({ url: URLX, dir, spawnImpl: sp, now: () => new Date('2026-12-05T10:30:15Z') });
    expect(b).toMatchObject({ verified: true, bytes: 11 }); expect(path.basename(b.file)).toBe('erp-20261205-103015.dump'); expect(fs.existsSync(b.file)).toBe(true);
    expect(sp.calls.map((c) => c.cmd)).toEqual(['pg_dump', 'pg_restore']); expect(sp.calls[0].args).toContain('--format=custom'); expect(sp.calls[0].args).toContain('erp_prod');
    for (const c of sp.calls) { expect(c.args.join(' ')).not.toMatch(/p@ss|w0rd|erp_user/); expect(c.env).toMatchObject({ PGPASSWORD: 'p@ss/w0rd', PGUSER: 'erp_user', PGHOST: 'db.example.com', PGSSLMODE: 'require' }); }
  });
  it('a failed pg_dump leaves no half-written file and says why', async () => {
    const dir = tmp(); const sp = fakeSpawn((cmd, args) => { fs.writeFileSync(args.find((a) => a.startsWith('--file=')).slice(7), 'partial'); return { code: 1, err: 'connection refused' }; });
    await expect(backupDatabase({ url: URLX, dir, spawnImpl: sp })).rejects.toThrow(/could not be made: connection refused/); expect(fs.readdirSync(dir)).toEqual([]);
  });
  it('pg_dump missing on this machine is explained', async () => { await expect(backupDatabase({ url: URLX, dir: tmp(), spawnImpl: fakeSpawn(() => ({ error: 'spawn pg_dump ENOENT', errorCode: 'ENOENT' })) })).rejects.toThrow(/pg_dump is not installed/); });
  it('an empty file, or one that cannot be read back, is not a backup', async () => {
    await expect(backupDatabase({ url: URLX, dir: tmp(), spawnImpl: fakeSpawn((cmd, args) => { if (cmd === 'pg_dump') { fs.writeFileSync(args.find((a) => a.startsWith('--file=')).slice(7), ''); return {}; } return {}; }) })).rejects.toThrow(/empty/);
    await expect(backupDatabase({ url: URLX, dir: tmp(), spawnImpl: fakeSpawn((cmd, args) => (cmd === 'pg_dump' ? good(cmd, args) : { code: 1, err: 'not a valid archive' })) })).rejects.toThrow(/did not pass its check: not a valid archive/);
  });

  describe('the guard in front of migrations', () => {
    const client = (tableExists, applied) => ({ query: async (sql) => (/to_regclass/.test(sql) ? { rows: [{ t: tableExists ? 'schema_migrations' : null }] } : { rows: applied.map((version) => ({ version })) }) });
    const all = fs.readdirSync(DIR).filter((f) => /\.sql$/.test(f)).sort(); const logs = []; const log = (m) => logs.push(m);
    const base = (o) => ({ dir: DIR, url: URLX, backupDir: tmp(), enabled: true, allowWithoutBackup: false, log, ...o });
    it('does nothing when there is nothing to apply, or when the database is new', async () => {
      expect((await guardMigrations(base({ client: client(true, all), spawnImpl: fakeSpawn(good) }))).skipped).toBe('nothing to apply'); expect((await guardMigrations(base({ client: client(false, []), spawnImpl: fakeSpawn(good) }))).skipped).toBe('new database');
      expect(await pendingMigrations({ client: client(true, all.slice(0, 2)), dir: DIR })).toMatchObject({ hasData: true, pending: all.slice(2) });
    });
    it('takes a verified backup first when migrations are pending on a database that holds data', async () => {
      const sp = fakeSpawn(good); const r = await guardMigrations(base({ client: client(true, all.slice(0, 3)), spawnImpl: sp })); expect(r.backup).toMatchObject({ verified: true }); expect(sp.calls[0].cmd).toBe('pg_dump'); expect(logs.join('\n')).toMatch(/backup before migration/);
    });
    it('REFUSES to continue when the backup fails - unless the operator says one was made another way', async () => {
      const failing = fakeSpawn(() => ({ code: 1, err: 'no route to host' })); await expect(guardMigrations(base({ client: client(true, all.slice(0, 3)), spawnImpl: failing }))).rejects.toThrow(/Refusing to change a database that holds data without a backup.*ALLOW_MIGRATE_WITHOUT_BACKUP/s);
      const r = await guardMigrations(base({ client: client(true, all.slice(0, 3)), spawnImpl: failing, allowWithoutBackup: true })); expect(r.skipped).toBe('allowed without backup'); expect(logs.join('\n')).toMatch(/WARNING.*provider/);
    });
    it('can be switched off (development)', async () => { const sp = fakeSpawn(good); expect((await guardMigrations(base({ client: client(true, all.slice(0, 3)), spawnImpl: sp, enabled: false }))).skipped).toMatch(/switched off/); expect(sp.calls).toEqual([]); });
  });
});

const hasPg = (() => { try { for (const tool of ['pg_dump','pg_restore']) execFileSync(tool, ['--version'], { stdio: 'ignore' }); return !!process.env.PG_TEST_URL; } catch (_) { return false; } })();
(hasPg ? describe : describe.skip)('real pg_dump: backup, then restore into a new database, and the data is the same', () => {
  it('round trip', async () => {
    const { Pool } = require('pg'); const { migrate } = require('../database/migrate'); const base = new URL(process.env.PG_TEST_URL); const name = (n) => `bk_${process.pid}_${Date.now()}_${n}`; const src = name('src'); const dst = name('dst');
    const withDb = (db) => { const u = new URL(base); u.pathname = `/${db}`; return u.toString(); }; const admin = new Pool({ connectionString: process.env.PG_TEST_URL, max: 1 });
    try {
      await admin.query(`CREATE DATABASE ${src}`); const pool = new Pool({ connectionString: withDb(src), max: 2 }); const c = await pool.connect(); try { await migrate({ client: c, dir: DIR }); } finally { c.release(); }
      await pool.query("INSERT INTO sync_rows (tbl, sync_id, rev, cols) VALUES ('customers', 'aaaaaaaa-aaaa-4aaa-8aaa-000000000001', 1, '{\"full_name\":\"Ali Raza\"}')"); await pool.end();
      const dir = tmp(); const b = await backupDatabase({ url: withDb(src), dir }); expect(b.bytes).toBeGreaterThan(1000);
      await admin.query(`CREATE DATABASE ${dst}`); execFileSync('pg_restore', ['--no-owner', `--dbname=${withDb(dst)}`, b.file], { stdio: 'pipe' });
      const copy = new Pool({ connectionString: withDb(dst), max: 1 }); expect((await copy.query("SELECT cols->>'full_name' AS n FROM sync_rows")).rows).toEqual([{ n: 'Ali Raza' }]); expect((await copy.query('SELECT count(*)::int AS n FROM schema_migrations')).rows[0].n).toBe(fs.readdirSync(DIR).filter((f) => /\.sql$/.test(f)).length); await copy.end();
    } finally { await admin.query(`DROP DATABASE IF EXISTS ${src}`); await admin.query(`DROP DATABASE IF EXISTS ${dst}`); await admin.end(); }
  });
});
