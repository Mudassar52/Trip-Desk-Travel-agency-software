/**
 * Reads and validates the environment ONCE at start-up. In production every problem is reported together and the server refuses to start,
 * so a missing or weak secret can never reach a running system. Nothing here has a default for a secret.
 */
const path = require('path');
const PLACEHOLDERS = ['change-me', 'changeme', 'secret', 'password', 'your-secret-here', 'replace-me'];

function loadConfig(env = process.env) {
  const production = env.NODE_ENV === 'production';
  const problems = [];
  const need = (k) => { if (!env[k] || !String(env[k]).trim()) problems.push(`${k} is required.`); return env[k]; };
  const jwtSecret = production ? need('JWT_SECRET') : (env.JWT_SECRET || '');
  if (jwtSecret) {
    if (String(jwtSecret).length < 32) problems.push('JWT_SECRET must be at least 32 characters.');
    if (PLACEHOLDERS.some((p) => String(jwtSecret).toLowerCase().includes(p))) problems.push('JWT_SECRET looks like a placeholder - generate a random value.');
  }
  const databaseUrl = production ? need('DATABASE_URL') : env.DATABASE_URL;
  const port = Number(env.PORT || 3000);
  if (!Number.isInteger(port) || port < 1 || port > 65535) problems.push('PORT must be a valid port number.');
  const num = (k, d, min, max) => { const v = env[k] === undefined ? d : Number(env[k]); if (!Number.isFinite(v) || v < min || v > max) { problems.push(`${k} must be a number between ${min} and ${max}.`); return d; } return v; };
  // Email: a sign-in provider needs its secret and redirect address, and the key that encrypts stored tokens.
  for (const [id, secret, redirect] of [['GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET', 'GOOGLE_REDIRECT_URI'], ['MS_CLIENT_ID', 'MS_CLIENT_SECRET', 'MS_REDIRECT_URI']]) if (env[id]) { need(secret); need(redirect); if (production && !/^https:\/\//.test(env[redirect])) throw new Error(`${redirect} must be an https address in production.`); }
  if (env.EMAIL_ENCRYPTION_KEY && Buffer.from(env.EMAIL_ENCRYPTION_KEY, 'base64').length !== 32) throw new Error('EMAIL_ENCRYPTION_KEY must be 32 random bytes, base64 encoded.');
  // Durable file storage: required in production (Render's disk is wiped on every deploy); development falls back to a local folder.
  if (production) for (const k of ['S3_BUCKET', 'S3_ACCESS_KEY_ID', 'S3_SECRET_ACCESS_KEY']) need(k);
  const cfg = {
    production, port, databaseUrl, jwtSecret,
    setupKey: (env.SETUP_KEY || '').trim(),
    databaseSsl: env.DATABASE_SSL === 'true',
    requireHttps: env.REQUIRE_HTTPS ? env.REQUIRE_HTTPS !== 'false' : production,
    accessTtlSec: num('ACCESS_TOKEN_TTL_SEC', 900, 60, 3600),
    refreshTtlSec: num('REFRESH_TOKEN_TTL_SEC', 14 * 86400, 3600, 90 * 86400),
    maxFailedLogins: num('MAX_FAILED_LOGINS', 5, 3, 20),
    lockMinutes: num('LOCKOUT_MINUTES', 15, 1, 1440),
    loginRatePerMinute: num('LOGIN_RATE_PER_MINUTE', 10, 1, 1000),
    backupBeforeMigrate: env.BACKUP_BEFORE_MIGRATE ? env.BACKUP_BEFORE_MIGRATE === 'true' : production, backupDir: env.BACKUP_DIR || path.join(__dirname, '../../backups'), allowMigrateWithoutBackup: env.ALLOW_MIGRATE_WITHOUT_BACKUP === 'true',
    email: { encryptionKey: env.EMAIL_ENCRYPTION_KEY || null, google: env.GOOGLE_CLIENT_ID ? { clientId: env.GOOGLE_CLIENT_ID, clientSecret: env.GOOGLE_CLIENT_SECRET, redirectUri: env.GOOGLE_REDIRECT_URI } : null, microsoft: env.MS_CLIENT_ID ? { clientId: env.MS_CLIENT_ID, clientSecret: env.MS_CLIENT_SECRET, redirectUri: env.MS_REDIRECT_URI } : null, smtpEnabled: env.EMAIL_SMTP_ENABLED === 'true' },
    s3: env.S3_BUCKET ? { bucket: env.S3_BUCKET, region: env.S3_REGION || 'auto', endpoint: env.S3_ENDPOINT || null, accessKeyId: env.S3_ACCESS_KEY_ID, secretAccessKey: env.S3_SECRET_ACCESS_KEY, forcePathStyle: env.S3_FORCE_PATH_STYLE === 'true' } : null,
    localUploadDir: env.LOCAL_UPLOAD_DIR || path.join(__dirname, '../../data/uploads')
  };
  if (production && problems.length) throw new Error(`Invalid server configuration:\n - ${problems.join('\n - ')}`);
  return { ...cfg, problems };
}
// One policy for the API, the business worker and the owner bootstrap CLI.
// pg parses connectionString after options, so URL SSL settings can override ssl.
function databaseOptions(connectionString, enabled, rootFile = process.env.PGSSLROOTCERT) {
  if (!enabled) return { connectionString };
  const url = new URL(connectionString);
  for (const key of ['ssl', 'sslmode', 'sslrootcert', 'sslcert', 'sslkey', 'uselibpqcompat']) {
    if (url.searchParams.has(key)) {
      throw new Error('With DATABASE_SSL=true remove SSL parameters from DATABASE_URL. Use PGSSLROOTCERT for a private CA.');
    }
  }
  const ssl = { rejectUnauthorized: true };
  if (rootFile && rootFile !== 'system') ssl.ca = require('node:fs').readFileSync(rootFile, 'utf8');
  return { connectionString, ssl };
}
module.exports = { loadConfig, databaseOptions };
