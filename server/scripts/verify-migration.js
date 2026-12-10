#!/usr/bin/env node
/* Usage: DATABASE_URL=postgres://... node scripts/verify-migration.js audit.json [label]
   Compares the central database with the audit file made on the desktop (scripts/migration-audit.js in the desktop project). Exit code 0 = everything matches, 1 = differences,
   2 = could not run. The outcome is also kept in the migration_runs table.                                                                                                            */
const fs = require('fs'); const { Pool } = require('pg'); const { verifyAgainstDatabase } = require('../src/migration/verifyDb');
(async () => {
  const [file, label] = process.argv.slice(2); if (!file || !fs.existsSync(file) || !process.env.DATABASE_URL) { console.error('Usage: DATABASE_URL=... node scripts/verify-migration.js audit.json [label]'); process.exit(2); }
  const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 2, ssl: /localhost|127\.0\.0\.1/.test(process.env.DATABASE_URL) ? undefined : { rejectUnauthorized: false } });
  try {
    const r = await verifyAgainstDatabase({ pool, audit: JSON.parse(fs.readFileSync(file, 'utf8')), label: label || null });
    for (const c of r.checks) console.log(`${c.ok ? 'PASS' : 'FAIL'}  ${c.name}${c.ok ? '' : `   expected ${JSON.stringify(c.expected)}  found ${JSON.stringify(c.actual)}`}`);
    console.log(`\n${r.summary}`); process.exitCode = r.passed ? 0 : 1;
  } catch (e) { console.error('Could not run the check:', e.message); process.exitCode = 2; } finally { await pool.end(); }
})();
