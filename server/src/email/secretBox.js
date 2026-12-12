const crypto = require('crypto');
/** AES-256-GCM encryption for refresh tokens and SMTP passwords. Format "v1.<iv>.<tag>.<ciphertext>" (base64url). The key comes from the environment (EMAIL_ENCRYPTION_KEY,
 *  32 random bytes, base64) and exists only on the server. A wrong key or a changed byte makes decryption FAIL (it never returns garbage). */
function createSecretBox(keyB64) {
  const key = Buffer.from(String(keyB64 || ''), 'base64'); if (key.length !== 32) throw new Error('EMAIL_ENCRYPTION_KEY must be 32 random bytes, base64 encoded.');
  const b = (x) => Buffer.from(x).toString('base64url');
  return {
    encrypt(plain) { const iv = crypto.randomBytes(12); const c = crypto.createCipheriv('aes-256-gcm', key, iv); const ct = Buffer.concat([c.update(String(plain), 'utf8'), c.final()]); return `v1.${b(iv)}.${b(c.getAuthTag())}.${b(ct)}`; },
    decrypt(blob) { const [v, iv, tag, ct] = String(blob || '').split('.'); if (v !== 'v1' || !iv || !tag || !ct) throw new Error('bad secret format'); const d = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(iv, 'base64url')); d.setAuthTag(Buffer.from(tag, 'base64url')); return Buffer.concat([d.update(Buffer.from(ct, 'base64url')), d.final()]).toString('utf8'); }
  };
}
module.exports = { createSecretBox };
