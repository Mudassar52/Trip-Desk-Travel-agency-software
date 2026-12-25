const crypto = require('crypto');

/**
 * Password hashing with scrypt (Node built-in; OWASP-listed). Stored format:  scrypt$N$r$p$salt(b64)$hash(b64)
 * - verify is constant-time and never throws on a malformed stored value (it just says "no");
 * - needsRehash tells the caller to upgrade a weaker / legacy hash after a successful login;
 * - legacy hashes (the desktop app's bcrypt "$2a$/$2b$") are verified through an injected function, so existing staff passwords keep working
 *   after the import and are silently upgraded to scrypt on their first login.
 */
const DEFAULTS = { N: 2 ** 15, r: 8, p: 1, keylen: 64 };
const maxmem = (N, r) => 128 * N * r * 2;

function hashPassword(plain, params = {}) {
  const { N, r, p, keylen } = { ...DEFAULTS, ...params };
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(String(plain), salt, keylen, { N, r, p, maxmem: maxmem(N, r) });
  return `scrypt$${N}$${r}$${p}$${salt.toString('base64')}$${hash.toString('base64')}`;
}

function parse(stored) {
  const m = /^scrypt\$(\d+)\$(\d+)\$(\d+)\$([A-Za-z0-9+/=]+)\$([A-Za-z0-9+/=]+)$/.exec(String(stored || ''));
  if (!m) return null;
  const [N, r, p] = [Number(m[1]), Number(m[2]), Number(m[3])];
  if (N < 2 || (N & (N - 1)) !== 0 || N > 2 ** 20 || r < 1 || r > 32 || p < 1 || p > 16) return null;   // refuse absurd cost values from a corrupted row
  return { N, r, p, salt: Buffer.from(m[4], 'base64'), hash: Buffer.from(m[5], 'base64') };
}

const isLegacy = (stored) => /^\$2[aby]\$\d\d\$/.test(String(stored || ''));

/** -> { ok, needsRehash } */
async function verifyPassword(plain, stored, { legacyVerify = null, params = {} } = {}) {
  const want = { ...DEFAULTS, ...params };
  if (isLegacy(stored)) {
    if (!legacyVerify) return { ok: false, needsRehash: false };
    const ok = !!(await legacyVerify(String(plain), stored));
    return { ok, needsRehash: ok };
  }
  const h = parse(stored);
  if (!h) return { ok: false, needsRehash: false };
  let calc;
  try { calc = crypto.scryptSync(String(plain), h.salt, h.hash.length, { N: h.N, r: h.r, p: h.p, maxmem: maxmem(h.N, h.r) }); } catch (_) { return { ok: false, needsRehash: false }; }
  const ok = calc.length === h.hash.length && crypto.timingSafeEqual(calc, h.hash);
  return { ok, needsRehash: ok && (h.N < want.N || h.r < want.r || h.p < want.p) };
}

/** Policy for NEW passwords. Returns an error message or null. */
function passwordPolicyError(plain, username = '') {
  const s = String(plain || '');
  if (s.length < 10) return 'Password must be at least 10 characters.';
  if (s.length > 200) return 'Password is too long.';
  if (username && s.toLowerCase() === String(username).toLowerCase()) return 'Password must not be the same as the username.';
  if (/^(.)\1+$/.test(s)) return 'Password is too simple.';
  if (!/[A-Za-z]/.test(s) || !/[0-9]/.test(s)) return 'Password must contain letters and numbers.';
  return null;
}

module.exports = { hashPassword, verifyPassword, passwordPolicyError, isLegacy, DEFAULTS };
