const { SYNCED_TABLES, verify } = require('./snapshot');
/** Reads the central copy of every synchronised table from PostgreSQL, compares it with the desktop's audit file and records the outcome in migration_runs. */
async function verifyAgainstDatabase({ pool, audit, label = null }) {
  if (!audit || audit.version !== 1 || !audit.snapshot) throw new Error('This is not an audit file written by scripts/migration-audit.js.');
  const central = {}; for (const t of SYNCED_TABLES) central[t] = (await pool.query('SELECT sync_id, cols, fk FROM sync_rows WHERE tbl = $1 AND NOT deleted', [t])).rows;
  const result = verify(audit, central);
  await pool.query('INSERT INTO migration_runs (label, passed, summary, report) VALUES ($1,$2,$3,$4)', [label, result.passed, result.summary, JSON.stringify({ checks: result.checks, auditCreatedAt: audit.createdAt, localIntegrity: audit.integrity, notSynced: audit.notSynced })]);
  return result;
}
module.exports = { verifyAgainstDatabase };
