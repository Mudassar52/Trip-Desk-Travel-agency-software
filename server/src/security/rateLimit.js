/** Fixed-window limiter (in memory; one server instance). hit(key) -> { allowed, remaining, retryAfterSec }. Clock is injectable for tests. */
function createRateLimiter({ max, windowSec, now = () => Date.now() }) {
  const buckets = new Map();
  return {
    hit(key) {
      const t = now();
      let b = buckets.get(key);
      if (!b || t >= b.reset) { b = { count: 0, reset: t + windowSec * 1000 }; buckets.set(key, b); }
      b.count += 1;
      if (buckets.size > 10000) for (const [k, v] of buckets) if (t >= v.reset) buckets.delete(k);   // keep memory bounded
      return { allowed: b.count <= max, remaining: Math.max(0, max - b.count), retryAfterSec: Math.ceil((b.reset - t) / 1000) };
    }
  };
}
module.exports = { createRateLimiter };
