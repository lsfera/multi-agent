import { Clock, Effect } from "effect";

/** ISO timestamp from the Effect Clock, so programs stay deterministic under TestClock. */
export const nowIso = Effect.map(Clock.currentTimeMillis, (ms) => new Date(ms).toISOString());
