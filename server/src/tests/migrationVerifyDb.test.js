const path = require('path');
const { verifyAgainstDatabase } = require('../migration/verifyDb'); const { buildSnapshot } = require('../migration/snapshot');
const URL = process.env.PG_TEST_URL;
if (!URL) { describe('verify against PostgreSQL', () => { it('skipped - set PG_TEST_URL', () => { expect(true).toBe(true); }); }); }
else {
  const { Pool } = require('pg'); const { migrate } = require('../database/migrate'); let n = 0;
  const U = (k) => `aaaaaaaa-aaaa-4aaa-8aaa-${String(k).padStart(12, '0')}`;
  async function fresh() { const schema = `v_${process.pid}_${Date.now()}_${n++}`; const admin = new Pool({ connectionString: URL, max: 1 }); await admin.query(`CREATE SCHEMA ${schema}`); await admin.end(); const pool = new Pool({ connectionString: URL, max: 3, options: `-c search_path=${schema}` }); const c = await pool.connect(); try { await migrate({ client: c, dir: path.join(__dirname, '../../migrations') }); } finally { c.release(); } return pool; }
  const put = (pool, tbl, id, cols, fk = {}) => pool.query('INSERT INTO sync_rows (tbl, sync_id, rev, cols, fk) VALUES ($1,$2,1,$3,$4)', [tbl, id, JSON.stringify(cols), JSON.stringify(fk)]);
  const rows = { customers: [{ cols: { full_name: 'Ali' }, fk: {} }], invoices: [{ cols: { invoice_number: 'I-1', subtotal: 100, discount: 0, tax: 0, total: 100, paid_amount: 40, status: 'Partially Paid' }, fk: { customer_id: U(1) } }] };
  const audit = () => ({ version: 1, createdAt: '2026-12-01T00:00:00.000Z', integrity: { ok: true, messages: [] }, notSynced: [], references: { invoices: { customer_id: 'customers' } }, poly: {}, snapshot: buildSnapshot(rows, { customerRef: (r) => r.fk.customer_id || 'none' }) });
  describe('verify against the real central database (PostgreSQL)', () => {
    it('passes for a faithful copy, ignores deleted rows, fails when something differs, and keeps a log of every run', async () => {
      const pool = await fresh(); await put(pool, 'customers', U(1), { full_name: 'Ali' }); await put(pool, 'invoices', U(2), rows.invoices[0].cols, { customer_id: U(1) });
      await pool.query("INSERT INTO sync_rows (tbl, sync_id, rev, cols, fk, deleted) VALUES ('customers', $1, 2, '{\"full_name\":\"Gone\"}', '{}', true)", [U(9)]);
      const ok = await verifyAgainstDatabase({ pool, audit: audit(), label: 'first import' }); expect(ok.passed).toBe(true);
      await pool.query("UPDATE sync_rows SET cols = jsonb_set(cols, '{total}', '101') WHERE tbl = 'invoices'"); const bad = await verifyAgainstDatabase({ pool, audit: audit() }); expect(bad.passed).toBe(false); expect(bad.checks.filter((c) => !c.ok).map((c) => c.name)).toContain('invoices.total: total');
      const log = (await pool.query('SELECT label, passed, summary FROM migration_runs ORDER BY id')).rows; expect(log.map((r) => r.passed)).toEqual([true, false]); expect(log[0].label).toBe('first import'); expect(log[1].summary).toMatch(/FAILED/);
      await expect(verifyAgainstDatabase({ pool, audit: { nope: 1 } })).rejects.toThrow(/not an audit file/); await pool.end();
    });
  });
}
