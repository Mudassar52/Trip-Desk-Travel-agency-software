const crypto = require('crypto');
const { hashPassword, verifyPassword, passwordPolicyError } = require('../security/password');
const { signJwt, verifyJwt, newRefreshToken, hashToken } = require('../security/tokens');
const { createRateLimiter } = require('../security/rateLimit');
const { verifyChain, entryHash, GENESIS } = require('../security/auditChain');
const { ROLE_PRESETS, MODULES } = require('../security/roles');

const FAST = { N: 1024, r: 8, p: 1 };
const SECRET = 'x'.repeat(40);
const opts = { issuer: 'i', audience: 'a' };

describe('password hashing', () => {
  it('round-trips, uses a new salt every time, and rejects a wrong password', async () => {
    const a = hashPassword('Correct-Horse-9', FAST); const b = hashPassword('Correct-Horse-9', FAST);
    expect(a).not.toBe(b);
    expect(a.startsWith('scrypt$1024$8$1$')).toBe(true);
    expect((await verifyPassword('Correct-Horse-9', a, { params: FAST })).ok).toBe(true);
    expect((await verifyPassword('correct-horse-9', a, { params: FAST })).ok).toBe(false);
  });
  it('never throws on a damaged stored value and refuses absurd cost parameters', async () => {
    for (const bad of [null, '', 'plain', 'scrypt$x$y$z$a$b', 'scrypt$3$8$1$AAAA$AAAA', 'scrypt$1073741824$8$1$AAAA$AAAA', 'scrypt$1024$8$1$AAAA']) expect((await verifyPassword('pw', bad, { params: FAST })).ok).toBe(false);
  });
  it('flags a weaker hash for upgrade, and verifies legacy bcrypt only through the injected function', async () => {
    const weak = hashPassword('Correct-Horse-9', { N: 512, r: 8, p: 1 });
    expect(await verifyPassword('Correct-Horse-9', weak, { params: FAST })).toEqual({ ok: true, needsRehash: true });
    const legacy = '$2b$10$abcdefghijklmnopqrstuv';
    expect((await verifyPassword('pw', legacy, { params: FAST })).ok).toBe(false);                                   // no verifier -> never accepts
    const lv = async (plain, stored) => stored === legacy && plain === 'old-secret-1';
    expect(await verifyPassword('old-secret-1', legacy, { legacyVerify: lv, params: FAST })).toEqual({ ok: true, needsRehash: true });
    expect((await verifyPassword('nope', legacy, { legacyVerify: lv, params: FAST })).ok).toBe(false);
  });
  it('policy for new passwords', () => {
    expect(passwordPolicyError('short1')).toMatch(/at least 10/);
    expect(passwordPolicyError('aaaaaaaaaaaa')).toMatch(/too simple/);
    expect(passwordPolicyError('onlyletterss')).toMatch(/letters and numbers/);
    expect(passwordPolicyError('Ali.Raza.2026', 'ali.raza.2026')).toMatch(/same as the username/);
    expect(passwordPolicyError('Strong-Pass-2026', 'ali')).toBeNull();
  });
});

describe('JWT', () => {
  const T = Date.parse('2026-12-01T09:00:00Z');
  it('signs and verifies; every claim is enforced', () => {
    const tok = signJwt({ sub: 'u1' }, SECRET, { ...opts, ttlSec: 900, now: T });
    expect(verifyJwt(tok, SECRET, { ...opts, now: T + 1000 }).sub).toBe('u1');
    expect(() => verifyJwt(tok, SECRET, { ...opts, now: T + 901 * 1000 + 6000 })).toThrow(/expired/i);
    expect(() => verifyJwt(tok, SECRET, { issuer: 'other', audience: 'a', now: T })).toThrow(/Invalid/);
    expect(() => verifyJwt(tok, SECRET, { issuer: 'i', audience: 'other', now: T })).toThrow(/Invalid/);
    expect(() => verifyJwt(tok, 'y'.repeat(40), { ...opts, now: T })).toThrow(/Invalid/);
    expect(() => signJwt({}, 'short', { ...opts, ttlSec: 1 })).toThrow(/32 characters/);
  });
  it('rejects tampering, alg:none, other algorithms and malformed tokens', () => {
    const tok = signJwt({ sub: 'u1', role: 'staff' }, SECRET, { ...opts, ttlSec: 900, now: T });
    const [h, p, s] = tok.split('.');
    const forged = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(p, 'base64url')), role: 'owner' })).toString('base64url');
    expect(() => verifyJwt(`${h}.${forged}.${s}`, SECRET, { ...opts, now: T })).toThrow(/Invalid/);
    const none = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url');
    expect(() => verifyJwt(`${none}.${p}.`, SECRET, { ...opts, now: T })).toThrow(/algorithm/);
    const hs512 = Buffer.from(JSON.stringify({ alg: 'HS512', typ: 'JWT' })).toString('base64url');
    expect(() => verifyJwt(`${hs512}.${p}.${s}`, SECRET, { ...opts, now: T })).toThrow(/algorithm/);
    for (const bad of ['', 'a.b', 'a.b.c.d', '!!.!!.!!', null, undefined]) expect(() => verifyJwt(bad, SECRET, { ...opts, now: T })).toThrow(/Malformed|Invalid|algorithm/);
  });
  it('refresh tokens are random and only their hash is stored', () => {
    const a = newRefreshToken(); const b = newRefreshToken();
    expect(a).not.toBe(b); expect(a.length).toBeGreaterThan(40);
    expect(hashToken(a)).toMatch(/^[0-9a-f]{64}$/); expect(hashToken(a)).not.toContain(a);
  });
});

describe('rate limiter and audit chain', () => {
  it('blocks after the limit, reports when to retry, and resets after the window', () => {
    let t = 0; const rl = createRateLimiter({ max: 3, windowSec: 60, now: () => t });
    expect([1, 2, 3].map(() => rl.hit('ip').allowed)).toEqual([true, true, true]);
    const blocked = rl.hit('ip'); expect(blocked.allowed).toBe(false); expect(blocked.retryAfterSec).toBe(60);
    expect(rl.hit('other-ip').allowed).toBe(true);
    t = 61000; expect(rl.hit('ip').allowed).toBe(true);
  });
  it('detects an edited, deleted or re-ordered entry', () => {
    const mk = (n) => { const rows = []; let prev = GENESIS; for (let i = 1; i <= n; i++) { const e = { seq: i, at: `2026-12-0${i}`, actor_id: 'u', action: `a${i}`, entity: null, entity_id: null, detail: null, prev_hash: prev }; e.hash = entryHash(prev, e); rows.push(e); prev = e.hash; } return rows; };
    expect(verifyChain(mk(4))).toEqual({ ok: true });
    // key order inside `detail` must not matter (jsonb reorders keys), but any change of value must
    const a = { seq: 1, at: 't', actor_id: null, action: 'x', entity: null, entity_id: null, detail: { b: 1, a: { d: [1, { z: 1, y: 2 }], c: 'x' } } };
    const b = { ...a, detail: { a: { c: 'x', d: [1, { y: 2, z: 1 }] }, b: 1 } };
    expect(entryHash(GENESIS, a)).toBe(entryHash(GENESIS, b));
    expect(entryHash(GENESIS, { ...a, detail: { ...a.detail, b: 2 } })).not.toBe(entryHash(GENESIS, a));
    const edited = mk(4); edited[1].action = 'changed'; expect(verifyChain(edited)).toEqual({ ok: false, brokenAt: 2 });
    const deleted = mk(4); deleted.splice(1, 1); expect(verifyChain(deleted).ok).toBe(false);
    const swapped = mk(4); [swapped[1], swapped[2]] = [swapped[2], swapped[1]]; expect(verifyChain(swapped).ok).toBe(false);
  });
});

describe('role presets (the examples from the master prompt)', () => {
  const p = (role, m, a) => !!(ROLE_PRESETS[role].permissions[m] && ROLE_PRESETS[role].permissions[m][a]);
  const cap = (role, c) => ROLE_PRESETS[role].capabilities.includes(c);
  it('eight roles; every preset covers every module', () => {
    expect(Object.keys(ROLE_PRESETS)).toEqual(['Owner', 'Administrator', 'Manager', 'Booking Officer', 'Accountant', 'Sales Agent', 'Operations Staff', 'Read Only Staff']);
    for (const r of Object.values(ROLE_PRESETS)) expect(Object.keys(r.permissions).sort()).toEqual([...MODULES].sort());
  });
  it('a booking officer creates bookings but cannot delete payments or see profit', () => {
    expect(p('Booking Officer', 'bookings', 'create')).toBe(true);
    expect(p('Booking Officer', 'payments', 'delete')).toBe(false); expect(p('Booking Officer', 'payments', 'edit')).toBe(false);
    expect(cap('Booking Officer', 'view_profit')).toBe(false); expect(p('Booking Officer', 'reports', 'view')).toBe(false); expect(p('Booking Officer', 'staff', 'view')).toBe(false);
  });
  it('an accountant manages money but not users; read-only staff change nothing', () => {
    expect(p('Accountant', 'payments', 'create')).toBe(true); expect(p('Accountant', 'ledger', 'edit')).toBe(true); expect(cap('Accountant', 'view_profit')).toBe(true);
    expect(p('Accountant', 'staff', 'view')).toBe(false); expect(p('Accountant', 'staff', 'edit')).toBe(false);
    for (const m of MODULES) for (const a of ['create', 'edit', 'delete']) expect(p('Read Only Staff', m, a)).toBe(false);
    expect(p('Read Only Staff', 'payments', 'view')).toBe(false);
  });
  it('only Owner is owner; Manager cannot delete anything or touch backup', () => {
    expect(Object.entries(ROLE_PRESETS).filter(([, r]) => r.isOwner).map(([n]) => n)).toEqual(['Owner']);
    for (const m of MODULES) expect(p('Manager', m, 'delete')).toBe(m === 'tasks' || m === 'deadlines');
    expect(p('Manager', 'backup', 'view')).toBe(false);
  });
  it('the module list is identical to the desktop app', () => {
    let desk = null; try { desk = require('../../../electron/services/permissionModules.js').PERMISSION_MODULES.map((m) => m.key); } catch (_) { /* server deployed alone */ }
    if (desk) expect([...MODULES].sort()).toEqual([...desk].sort());
  });
});
