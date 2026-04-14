/**
 * Rate-limit token bucket store.
 *
 * Today's in-process impl holds a `Map<apiKey, TokenBucket>` inside the
 * HTTP server. v0.3 will swap this for a Redis-backed impl so per-key
 * budgets don't 2× when worker count doubles. The interface is the
 * seam — `createHttpServer` accepts any impl and calls `try_consume`
 * / `snapshot` once per authenticated request.
 *
 * Contract:
 *   - `try_consume` is atomic per api_key. Returns true only when a
 *     token was actually debited; false means the caller should reply
 *     429.
 *   - Keys not registered in the store behave as unlimited (return
 *     true from `try_consume`, null from `snapshot`). The HTTP layer
 *     registers buckets for keys with `rate` config and leaves others
 *     uncapped.
 */

export interface BucketSnapshot {
  tokens: number;
  capacity: number;
}

export interface RateLimitConfig {
  api_key: string;
  capacity: number;
  refill_per_sec: number;
}

export interface RateLimitStore {
  try_consume(api_key: string): boolean;
  snapshot(api_key: string): BucketSnapshot | null;
}

interface Bucket {
  tokens: number;
  capacity: number;
  refillPerSec: number;
  lastRefill: number;
}

export class InProcessRateLimitStore implements RateLimitStore {
  private readonly buckets = new Map<string, Bucket>();

  constructor(configs: readonly RateLimitConfig[] = []) {
    for (const c of configs) this.register(c);
  }

  register(c: RateLimitConfig): void {
    this.buckets.set(c.api_key, {
      tokens: c.capacity,
      capacity: c.capacity,
      refillPerSec: c.refill_per_sec,
      lastRefill: Date.now(),
    });
  }

  try_consume(api_key: string): boolean {
    const b = this.buckets.get(api_key);
    if (!b) return true;
    this.refill(b, Date.now());
    if (b.tokens >= 1) {
      b.tokens -= 1;
      return true;
    }
    return false;
  }

  snapshot(api_key: string): BucketSnapshot | null {
    const b = this.buckets.get(api_key);
    if (!b) return null;
    this.refill(b, Date.now());
    return { tokens: b.tokens, capacity: b.capacity };
  }

  private refill(b: Bucket, now: number): void {
    const elapsed = (now - b.lastRefill) / 1000;
    if (elapsed <= 0) return;
    b.tokens = Math.min(b.capacity, b.tokens + elapsed * b.refillPerSec);
    b.lastRefill = now;
  }
}
