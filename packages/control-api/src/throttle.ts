/**
 * Token bucket per key, in memory. Approximate across several ingress instances (each has its own bucket); an exact
 * global limit would need shared state [Unverified]. The caller gives the time, so tests do not sleep and there is one clock.
 */
export class TokenBuckets {
  private readonly buckets = new Map<string, { tokens: number; at: number }>()

  /** Takes a token for `key` at `perMinute`, at time `t` (ms). Returns 0 if allowed, otherwise seconds until a token is available. */
  take(key: string, perMinute: number, t: number): number {
    const b = this.buckets.get(key) ?? { tokens: perMinute, at: t }
    const refilled = Math.min(perMinute, b.tokens + ((t - b.at) / 60_000) * perMinute)
    if (refilled >= 1) {
      this.buckets.set(key, { tokens: refilled - 1, at: t })
      return 0
    }
    this.buckets.set(key, { tokens: refilled, at: t })
    return Math.ceil(((1 - refilled) / perMinute) * 60)
  }
}
