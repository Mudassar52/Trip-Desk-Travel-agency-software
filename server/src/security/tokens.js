const crypto = require('crypto');

/**
 * Minimal HS256 JWT (Node built-in crypto) + opaque refresh tokens.
 * Safety rules: only HS256 is accepted (so "alg":"none" and algorithm-swap tricks fail), the signature is compared in constant time,
 * and iss / aud / exp / nbf are all enforced. Refresh tokens are random, shown to the client once and stored only as a SHA-256 hash.
 */
const b64u = (buf) => Buffer.from(buf).toString('base64url');
const fromB64u = (s) => Buffer.from(String(s), 'base64url');
const sign = (data, secret) => crypto.createHmac('sha256', secret).update(data).digest();

class TokenError extends Error { constructor(code, message) { super(message); this.code = code; } }

function signJwt(claims, secret, { issuer, audience, ttlSec, now = Date.now() }) {
  if (!secret || String(secret).length < 32) throw new Error('JWT secret must be at least 32 characters.');
  const iat = Math.floor(now / 1000);
  const body = { ...claims, iss: issuer, aud: audience, iat, nbf: iat, exp: iat + ttlSec };
  const head = b64u(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const payload = b64u(JSON.stringify(body));
  return `${head}.${payload}.${b64u(sign(`${head}.${payload}`, secret))}`;
}

function verifyJwt(token, secret, { issuer, audience, now = Date.now(), leewaySec = 5 }) {
  const parts = String(token || '').split('.');
  if (parts.length !== 3) throw new TokenError('MALFORMED', 'Malformed token.');
  let head; let body;
  try { head = JSON.parse(fromB64u(parts[0]).toString('utf8')); body = JSON.parse(fromB64u(parts[1]).toString('utf8')); } catch (_) { throw new TokenError('MALFORMED', 'Malformed token.'); }
  if (!head || head.alg !== 'HS256') throw new TokenError('BAD_ALG', 'Unsupported token algorithm.');
  const good = sign(`${parts[0]}.${parts[1]}`, secret);
  const given = fromB64u(parts[2]);
  if (given.length !== good.length || !crypto.timingSafeEqual(given, good)) throw new TokenError('BAD_SIGNATURE', 'Invalid token.');
  const t = Math.floor(now / 1000);
  if (body.iss !== issuer) throw new TokenError('BAD_ISSUER', 'Invalid token.');
  if (body.aud !== audience) throw new TokenError('BAD_AUDIENCE', 'Invalid token.');
  if (typeof body.exp !== 'number' || t > body.exp + leewaySec) throw new TokenError('EXPIRED', 'Token expired.');
  if (typeof body.nbf === 'number' && t + leewaySec < body.nbf) throw new TokenError('NOT_YET_VALID', 'Token not yet valid.');
  return body;
}

const newRefreshToken = () => crypto.randomBytes(32).toString('base64url');
const hashToken = (t) => crypto.createHash('sha256').update(String(t)).digest('hex');
const newId = () => crypto.randomUUID();

module.exports = { signJwt, verifyJwt, newRefreshToken, hashToken, newId, TokenError };
