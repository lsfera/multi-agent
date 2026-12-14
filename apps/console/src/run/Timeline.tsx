import { useState } from "react"
import { duration, type Span, type SpanKind, ticks } from "./model"

const LEGEND: Array<{ kind: SpanKind; label: string }> = [
  { kind: "model", label: "Model" },
  { kind: "tool", label: "Tool" },
  { kind: "waiting", label: "Waiting for a person" }
]

/** One row per thing the run did, on one time axis. Every value is also in the history below it. */
export function Timeline(
  { spans, start, end, onOpen }: { spans: Span[]; start: number; end: number; onOpen: (eventId: string) => void }
) {
  const [over, setOver] = useState<number>()
  // A record written by another machine may start a little before the run says it did.
  const from = Math.min(start, ...spans.map((s) => s.start))
  const total = Math.max(1, end - from, ...spans.map((s) => s.end - from))
  const pct = (ms: number) => `${(100 * ms) / total}%`
  const marks = ticks(total)
  if (spans.length === 0) return <p className="muted">Nothing has happened yet.</p>
  return (
    <div className="timeline-chart">
      <div className="legend">
        {LEGEND.map((l) => (
          <span key={l.kind}>
            <i className={`swatch span-${l.kind}`} />
            {l.label}
          </span>
        ))}
      </div>
      <div className="tl-row tl-axis" aria-hidden="true">
        <span />
        <span className="tl-track">
          {marks.map((t) => <span key={t} className="tl-tick" style={{ left: pct(t) }}>{duration(t)}</span>)}
        </span>
      </div>
      {spans.map((s, i) => {
        const length = s.end - s.start
        const after = s.end - from
        // Near the right edge the words go before the mark.
        const flip = after / total > 0.82
        return (
          <button
            type="button"
            key={`${s.eventId}-${i}`}
            className="tl-row"
            onClick={() => onOpen(s.eventId)}
            onMouseEnter={() => setOver(i)}
            onMouseLeave={() => setOver(undefined)}
            onFocus={() => setOver(i)}
            onBlur={() => setOver(undefined)}
          >
            <span className="tl-label">
              {s.failed && <b className="tl-failed" aria-label="failed">✕</b>}
              {s.label}
            </span>
            <span className="tl-track">
              {marks.map((t) => <i key={t} className="tl-grid" style={{ left: pct(t) }} />)}
              {s.kind === "mark"
                ? <i className={`tl-dot${s.failed ? " tl-dot-failed" : ""}`} style={{ left: pct(s.start - from) }} />
                : (
                  <i
                    className={`tl-bar span-${s.kind}${s.open ? " tl-open" : ""}`}
                    style={{ left: pct(s.start - from), width: pct(length) }}
                  />
                )}
              {s.kind !== "mark" && (
                <span
                  className="tl-time"
                  style={flip ? { right: pct(total - (s.start - from)) } : { left: pct(after) }}
                >
                  {duration(length)}
                  {s.open ? "…" : ""}
                </span>
              )}
              {over === i && (
                <span className="tl-tip" role="tooltip" style={{ left: pct(Math.min(s.start - from, total * 0.6)) }}>
                  <strong>{s.kind === "mark" ? `at ${duration(s.start - from)}` : duration(length)}</strong>
                  <span>{s.label}{s.failed ? " (failed)" : ""}{s.open ? " (still going)" : ""}</span>
                  {s.kind !== "mark" && <span>from {duration(s.start - from)} to {duration(after)}</span>}
                </span>
              )}
            </span>
          </button>
        )
      })}
    </div>
  )
}
