#!/usr/bin/env node
/* Usage: DATABASE_URL=postgres://... node scripts/backup-db.js [folder]      (needs pg_dump / pg_restore from the PostgreSQL client tools)
   Writes a compressed backup, checks that it can be read back, and prints its path. Restore: see docs/upgrade-v2/BACKUP_AND_RECOVERY.md                                    */
const { backupDatabase } = require('../src/database/backup');
(async () => {
  if (!process.env.DATABASE_URL) { console.error('DATABASE_URL is not set.'); process.exit(2); }
  try { const b = await backupDatabase({ url: process.env.DATABASE_URL, dir: process.argv[2] || process.env.BACKUP_DIR || './backups' }); console.log(`Backup written and verified: ${b.file} (${b.bytes} bytes)`); }
  catch (e) { console.error(e.message); process.exit(1); }
})();
