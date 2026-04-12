import { getConfig } from "./config.js";

export type PhaseTiming = { phase: string; durationMs: number };

export type TimingSink = { write: (line: string) => unknown };

export type TimerOptions = {
  /** Where to write timing lines (defaults to process.stderr). */
  sink?: TimingSink;
  /** Explicit enable flag; falls back to getConfig().timing (ONI_TIMING env). */
  enabled?: boolean;
};

/**
 * Lightweight phase timer. Each start() returns a `finish()` function that
 * emits a single line to the sink when ONI_TIMING is enabled. Disabled by
 * default (getConfig().timing === false).
 *
 * Usage:
 *   const t = makeTimer();
 *   const stop = t.start("llm_call");
 *   // ...do work...
 *   stop();  // emits "[timing] llm_call 432ms" to stderr when enabled
 */
export function makeTimer(opts: TimerOptions = {}): {
  start: (phase: string) => () => PhaseTiming;
  enabled: boolean;
} {
  const enabled = opts.enabled ?? getConfig().timing;
  const sink: TimingSink = opts.sink ?? process.stderr;
  return {
    enabled,
    start(phase: string): () => PhaseTiming {
      const t0 = performance.now();
      return () => {
        const durationMs = Math.round(performance.now() - t0);
        const row: PhaseTiming = { phase, durationMs };
        if (enabled) {
          sink.write(`[timing] ${phase} ${durationMs}ms\n`);
        }
        return row;
      };
    },
  };
}
