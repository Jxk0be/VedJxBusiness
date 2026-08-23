/**
 * Two fixed windows over the same counter store: one per IP, one per site key.
 *
 * In-memory on purpose. At one API instance this is exact, and the failure mode
 * of a second instance is a doubled allowance — not a lost lead. Move it to
 * Postgres or Redis the day a second instance exists, not before.
 */
interface Window {
  count: number;
  resetAt: number;
}

const buckets = new Map<string, Window>();

export interface LimitResult {
  allowed: boolean;
  remaining: number;
  retryAfterSeconds: number;
}

export function hit(key: string, limit: number, windowMs: number, now = Date.now()): LimitResult {
  const existing = buckets.get(key);

  if (!existing || existing.resetAt <= now) {
    buckets.set(key, { count: 1, resetAt: now + windowMs });
    return { allowed: true, remaining: limit - 1, retryAfterSeconds: 0 };
  }

  existing.count += 1;
  const allowed = existing.count <= limit;
  return {
    allowed,
    remaining: Math.max(0, limit - existing.count),
    retryAfterSeconds: allowed ? 0 : Math.ceil((existing.resetAt - now) / 1000),
  };
}

/** Drops expired windows. Called opportunistically; the map stays small. */
export function sweep(now = Date.now()): void {
  for (const [key, window] of buckets) {
    if (window.resetAt <= now) buckets.delete(key);
  }
}

export function resetLimits(): void {
  buckets.clear();
}
