const { getDb } = require('../../src/database/db');

let provider=null;
function safe(){
 if(provider)return provider;
 try{
  const box=require('../../../src/email/secretBox').createSecretBox(process.env.EMAIL_ENCRYPTION_KEY);
  return {isEncryptionAvailable:()=>true,encryptString:v=>Buffer.from(box.encrypt(v)),decryptString:b=>box.decrypt(b.toString())};
 }catch{return null;}
}
function _useProviderForTests(p) { provider = p; }

function available() {
  const s = safe();
  try { return !!(s && s.isEncryptionAvailable && s.isEncryptionAvailable()); } catch (_) { return false; }
}

function set(name, value) {
  const v = String(value == null ? '' : value);
  if (!v) throw new Error('Empty secret.');
  if (!available()) throw new Error('This computer cannot protect passwords and keys (configure EMAIL_ENCRYPTION_KEY on the server), so they will not be saved. Nothing was stored.');
  const enc = safe().encryptString(v).toString('base64');
  getDb().prepare(
    `INSERT INTO email_settings (key, value, is_secret, updated_at) VALUES (?, ?, 1, datetime('now'))
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, is_secret = 1, updated_at = datetime('now')`
  ).run(name, enc);
}

function get(name) {
  const row = getDb().prepare('SELECT value FROM email_settings WHERE key = ? AND is_secret = 1').get(name);
  if (!row || !row.value || !available()) return null;
  try { return safe().decryptString(Buffer.from(row.value, 'base64')); } catch (_) { return null; }
}

const has = (name) => !!getDb().prepare("SELECT 1 FROM email_settings WHERE key = ? AND is_secret = 1 AND COALESCE(value,'') <> ''").get(name);
const clear = (name) => { getDb().prepare('DELETE FROM email_settings WHERE key = ? AND is_secret = 1').run(name); };

module.exports = { available, set, get, has, clear, _useProviderForTests };
