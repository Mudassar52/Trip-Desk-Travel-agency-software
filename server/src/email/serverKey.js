const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const {createSecretBox} = require('./secretBox');

// Keep the local key outside agency files and backups. Never replace a lost key.
async function ensureServerKey(pool, env = process.env) {
  const file = path.resolve(env.EMAIL_KEY_FILE || path.join(require('node:os').homedir(), '.trip-desk', 'email.key'));
  const {rows} = await pool.query(`SELECT value, true AS wrapped FROM agency.email_settings WHERE is_secret=1 AND value<>''
    UNION ALL SELECT refresh_token_enc, false FROM public.email_accounts WHERE refresh_token_enc IS NOT NULL`);
  let key = env.EMAIL_ENCRYPTION_KEY;
  // Hosted deployments can have ephemeral disks. Derive a dedicated key with
  // a per-database salt, only when no explicit key or key path is configured.
  if (!key && !env.EMAIL_KEY_FILE && env.JWT_SECRET?.length >= 32) {
    const selectSalt = async () => (await pool.query("SELECT value FROM agency.email_settings WHERE key='mail_key_salt_v1'")).rows[0]?.value;
    let salt = await selectSalt();
    if (!salt && !rows.length) {
      await pool.query("INSERT INTO agency.email_settings(key,value,is_secret) VALUES('mail_key_salt_v1',$1,0) ON CONFLICT DO NOTHING",[crypto.randomBytes(32).toString('base64')]);
      salt = await selectSalt();
    }
    if (salt) key = Buffer.from(crypto.hkdfSync('sha256',env.JWT_SECRET,Buffer.from(salt,'base64'),'Trip Desk / mail and Gemini / v1',32)).toString('base64');
  }
  if (!key) {
    if (!fs.existsSync(file)) {
      if (rows.length) throw Error('Restore the original EMAIL_ENCRYPTION_KEY or email.key before saving credentials.');
      fs.mkdirSync(path.dirname(file), {recursive:true,mode:0o700});
      try { fs.writeFileSync(file, crypto.randomBytes(32).toString('base64'), {flag:'wx',mode:0o600}); }
      catch (e) { if(e.code !== 'EEXIST') throw e; }
    }
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || (process.platform !== 'win32' && (stat.mode & 0o077))) throw Error('Email key must be a private file (chmod 600).');
    key = fs.readFileSync(file,'utf8').trim();
  }
  const box = createSecretBox(key);
  for(const row of rows) box.decrypt(row.wrapped ? Buffer.from(row.value,'base64').toString() : row.value);
  env.EMAIL_ENCRYPTION_KEY = key;
  return key;
}
module.exports = {ensureServerKey};
