/**
 * Exact-money helpers. Amounts are stored as SQLite REAL, so raw floating-point
 * arithmetic (0.1 + 0.2 = 0.30000000000000004) must never be compared directly.
 * Every comparison and every stored balance goes through round2 (nearest 0.01).
 */
const round2 = (n) => {
  const x = Number(n);
  return Number.isFinite(x) ? Math.round((x + Number.EPSILON) * 100) / 100 : 0; // blank / garbage counts as 0, never NaN
};
const add = (a, b) => round2(Number(a || 0) + Number(b || 0));
const sub = (a, b) => round2(Number(a || 0) - Number(b || 0));
/** true when a is strictly greater than b by at least one cent */
const gt = (a, b) => round2(a) - round2(b) >= 0.005;
/** true when a equals b to the cent */
const eq = (a, b) => Math.abs(round2(a) - round2(b)) < 0.005;

/** true when a is greater than or equal to b, to the cent */
const gte = (a, b) => round2(a) - round2(b) > -0.005;

module.exports = { round2, add, sub, gt, gte, eq };
