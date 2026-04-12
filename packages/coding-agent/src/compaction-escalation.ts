/**
 * S08 — compaction escalation ladder.
 *
 * Each overflow-triggered compaction bumps `state.compact_escalation_level`
 * by 1. The compaction node consults `applyEscalation` to derive the
 * effective `keep_recent_tokens` for this attempt, and `shouldAbort` to
 * decide whether the attempt should be skipped in favor of an
 * `EOVERFLOW_AFTER_COMPACT` halt.
 *
 * Pure functions, no I/O. Values are floored to integer tokens so downstream
 * `findCutPoint` always sees a whole count.
 */

/** Escalation level within a turn. 0 = no overflow; 4+ = abort. */
export type EscalationLevel = 0 | 1 | 2 | 3;

/**
 * Returns the `keep_recent_tokens` value to use for a compaction at the
 * given escalation level.
 *
 * - Level 0: return `baseKeepRecent` unchanged (no overflow yet).
 * - Levels 1-3: return `baseKeepRecent * steps[level - 1]`, floored.
 *
 * `steps` is expected to be the `settings.compaction.escalation_steps`
 * triple: `[level1Mult, level2Mult, level3Mult]`. Default `[1.0, 0.75, 0.5]`.
 */
export function applyEscalation(
  baseKeepRecent: number,
  level: EscalationLevel,
  steps: [number, number, number],
): number {
  if (level === 0) return baseKeepRecent;
  // steps is a tuple of exactly 3 numbers; indices 0..2 correspond to
  // levels 1..3 respectively. Fall back to the base multiplier if the
  // tuple is malformed (defensive — schema guarantees 3 entries).
  const mult = steps[level - 1] ?? 1.0;
  return Math.floor(baseKeepRecent * mult);
}

/**
 * Returns `true` when the level has moved past the ladder (level > 3) and
 * compaction must abort the turn instead of retrying.
 *
 * Parameter is typed wider than `EscalationLevel` so the node can feed a
 * computed "next level" (which may be 4) without an unsafe cast.
 */
export function shouldAbort(level: number): boolean {
  return level > 3;
}
