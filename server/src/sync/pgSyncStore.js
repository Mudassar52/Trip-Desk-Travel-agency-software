/**
 * PostgreSQL sync store (same behaviour as memorySyncStore.js; both run the SAME contract tests).
 * One advisory lock per transaction makes pushes strictly one-at-a-time, which is what keeps revisions and the feed order consistent
 * (office-scale traffic; revisit only if it is ever measured to be a bottleneck).
 * NOT VERIFIED in the development sandbox - verify with  PG_TEST_URL=postgres://... npm test  (tests/syncStoreContract.js).
 */
const SYNC_LOCK = 7301003;
const num = (v) => (v === null || v === undefined ? v : Number(v));

function createPgSyncStore(pool) {
  const rowOf = (r) => r && { rev: r.rev, cols: r.cols, fk: r.fk, deleted: r.deleted };
  const changeOf = (r) => ({ seq: num(r.seq), tbl: r.tbl, sync_id: r.sync_id, rev: r.rev, op: r.op, cols: r.cols || undefined, fk: r.fk || undefined, deltas: r.deltas || undefined, fields: r.fields, origin: r.origin, user_id: r.user_id, at: new Date(r.at).toISOString() });
  const txOn = (c) => ({
    async getRow(tbl, id) { return rowOf((await c.query('SELECT rev, cols, fk, deleted FROM sync_rows WHERE tbl = $1 AND sync_id = $2', [tbl, id])).rows[0]) || null; },
    async putRow(tbl, id, row) {
      await c.query(`INSERT INTO sync_rows (tbl, sync_id, rev, cols, fk, deleted) VALUES ($1,$2,$3,$4,$5,$6)
        ON CONFLICT (tbl, sync_id) DO UPDATE SET rev = $3, cols = $4, fk = $5, deleted = $6, updated_at = now()`, [tbl, id, row.rev, JSON.stringify(row.cols), JSON.stringify(row.fk || {}), !!row.deleted]);
    },
    async fieldsSince(tbl, id, rev) { return (await c.query('SELECT fields FROM sync_changes WHERE tbl = $1 AND sync_id = $2 AND rev > $3 ORDER BY seq', [tbl, id, rev])).rows.map((r) => r.fields); },
    async appendChange(ch) {
      const r = await c.query('INSERT INTO sync_changes (tbl, sync_id, rev, op, cols, fk, deltas, fields, origin, user_id) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING seq',
        [ch.tbl, ch.sync_id, ch.rev, ch.op, ch.cols ? JSON.stringify(ch.cols) : null, ch.fk ? JSON.stringify(ch.fk) : null, ch.deltas ? JSON.stringify(ch.deltas) : null, ch.fields || [], ch.origin || null, ch.user_id || null]);
      return num(r.rows[0].seq);
    },
    async getDone(opId) { if (!/^[0-9a-f-]{36}$/i.test(String(opId))) return null; const r = (await c.query('SELECT result FROM sync_ops WHERE op_id = $1', [opId])).rows[0]; return r ? r.result : null; },
    async setDone(opId, result) { await c.query('INSERT INTO sync_ops (op_id, result) VALUES ($1, $2) ON CONFLICT (op_id) DO NOTHING', [opId, JSON.stringify(result)]); }
  });
  return {
    kind: 'postgres',
    async transaction(fn) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query('SELECT pg_advisory_xact_lock($1)', [SYNC_LOCK]);
        const out = await fn(txOn(client));
        await client.query('COMMIT');
        return out;
      } catch (e) { try { await client.query('ROLLBACK'); } catch (_) { /* connection already gone */ } throw e; }
      finally { client.release(); }
    },
    async listChanges(since, limit, tables = null) {
      const r = tables ? await pool.query('SELECT * FROM sync_changes WHERE seq > $1 AND tbl = ANY($3::text[]) ORDER BY seq LIMIT $2', [since, limit, tables])
        : await pool.query('SELECT * FROM sync_changes WHERE seq > $1 ORDER BY seq LIMIT $2', [since, limit]);
      return r.rows.map(changeOf);
    },
    async maxSeq() { return num((await pool.query('SELECT COALESCE(MAX(seq), 0) AS m FROM sync_changes')).rows[0].m); },
    async getRow(tbl, id) { return txOn(pool).getRow(tbl, id); },
    async listRows(tbl) { return (await pool.query('SELECT sync_id, rev, cols, fk FROM sync_rows WHERE tbl = $1 AND NOT deleted ORDER BY updated_at, sync_id', [tbl])).rows.map((r) => ({ sync_id: r.sync_id, rev: r.rev, cols: r.cols, fk: r.fk })); },
    async countRows(tbl) { return num((await pool.query('SELECT count(*) AS n FROM sync_rows WHERE tbl = $1 AND NOT deleted', [tbl])).rows[0].n); }
  };
}
module.exports = { createPgSyncStore };
