/**
 * Token bucket per key, in memory. Approximate across several ingress instances (each has its own bucket); an exact
 * global limit would need shared state [Unverified]. The clock is injected so tests do not sleep.
 */
export class TokenBuckets {
  private readonly buckets = new Map<string, { tokens: number; at: number }>();
  constructor(private readonly now: () => number = Date.now) {}

  /** Takes a token for `key` at `perMinute`. Returns 0 if allowed, otherwise seconds until a token is available. */
  take(key: string, perMinute: number): number {
    const t = this.now();
    const b = this.buckets.get(key) ?? { tokens: perMinute, at: t };
    const refilled = Math.min(perMinute, b.tokens + ((t - b.at) / 60_000) * perMinute);
    if (refilled >= 1) {
      this.buckets.set(key, { tokens: refilled - 1, at: t });
      return 0;
    }
    this.buckets.set(key, { tokens: refilled, at: t });
    return Math.ceil(((1 - refilled) / perMinute) * 60);
  }
}
