const fs = require('fs'); const os = require('os'); const path = require('path');
const { migrate } = require('../database/migrate');

/** A fake PostgreSQL client: records every statement and remembers schema_migrations rows. */
function fakeClient({ failOn = null } = {}) {
  const log = []; const rows = new Map();
  return { log, rows, async query(text, params = []) {
    log.push(text.trim().split('\n')[0].slice(0, 60));
    if (failOn && text.includes(failOn)) throw new Error('boom');
    if (/^SELECT version, checksum/.test(text)) return { rows: [...rows].map(([version, checksum]) => ({ version, checksum })) };
    if (/^INSERT INTO schema_migrations/.test(text)) rows.set(params[0], params[1]);
    return { rows: [] };
  } };
}
const dirWith = (files) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'mig-')); for (const [n, s] of Object.entries(files)) fs.writeFileSync(path.join(d, n), s); return d; };

describe('migration runner', () => {
  it('applies new files in order, once, each in its own transaction, under the advisory lock', async () => {
    const dir = dirWith({ '002_b.sql': 'SELECT 2;', '001_a.sql': 'SELECT 1;', 'notes.txt': 'ignored' });
    const c = fakeClient();
    const r = await migrate({ client: c, dir });
    expect(r.applied).toEqual(['001_a.sql', '002_b.sql']);
    expect([...c.rows.keys()]).toEqual(['001_a.sql', '002_b.sql']);
    expect(c.log[0]).toMatch(/pg_advisory_lock/); expect(c.log[c.log.length - 1]).toMatch(/pg_advisory_unlock/);
    expect(c.log.filter((l) => l === 'BEGIN').length).toBe(2); expect(c.log.filter((l) => l === 'COMMIT').length).toBe(2);
    expect((await migrate({ client: c, dir })).applied).toEqual([]);          // second run: nothing to do
  });
  it('stops when an applied migration file was edited afterwards', async () => {
    const dir = dirWith({ '001_a.sql': 'SELECT 1;' }); const c = fakeClient();
    await migrate({ client: c, dir });
    fs.writeFileSync(path.join(dir, '001_a.sql'), 'SELECT 1; -- edited');
    await expect(migrate({ client: c, dir })).rejects.toThrow(/modified after it was applied/);
  });
  it('rolls back a failing migration, records nothing, and still releases the lock', async () => {
    const dir = dirWith({ '001_a.sql': 'SELECT 1;', '002_bad.sql': 'BAD SQL;' }); const c = fakeClient({ failOn: 'BAD SQL' });
    await expect(migrate({ client: c, dir })).rejects.toThrow(/002_bad.sql failed and was rolled back/);
    expect([...c.rows.keys()]).toEqual(['001_a.sql']);
    expect(c.log).toContain('ROLLBACK'); expect(c.log[c.log.length - 1]).toMatch(/pg_advisory_unlock/);
  });
  it('the real migration 001 contains what the security model relies on', () => {
    const sql = fs.readFileSync(path.join(__dirname, '../../migrations/001_auth_and_audit.sql'), 'utf8');
    for (const needle of ['CREATE TABLE users', 'CREATE UNIQUE INDEX ux_users_username ON users (lower(username))', 'ux_roles_single_owner', 'token_hash text PRIMARY KEY', 'BEFORE UPDATE OR DELETE ON audit_log', 'BEFORE TRUNCATE', 'at        text NOT NULL']) expect(sql.includes(needle)).toBe(true);
    expect(/organization_id\s+(uuid|text|integer|bigint)/.test(sql)).toBe(false);   // no tenant column (single agency)
  });
  it('migration 002 has the sync tables, the idempotency table and the append-only feed', () => {
    const sql = fs.readFileSync(path.join(__dirname, '../../migrations/002_sync.sql'), 'utf8');
    for (const needle of ['CREATE TABLE sync_rows', 'PRIMARY KEY (tbl, sync_id)', 'CREATE TABLE sync_changes', 'seq     bigserial PRIMARY KEY', 'CREATE TABLE sync_ops', 'op_id  uuid PRIMARY KEY', 'BEFORE UPDATE OR DELETE ON sync_changes', 'BEFORE TRUNCATE']) expect(sql.includes(needle)).toBe(true);
    expect(/organization_id\s+(uuid|text|integer|bigint)/.test(sql)).toBe(false);
  });
});
