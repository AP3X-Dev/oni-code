import type { CoreToolResult } from "./tool-host.js";
import type { ToolResultClass } from "./types.js";

/**
 * Tool-result classification helpers (S02). The tool-executor is the single
 * classification authority (PRP §Patterns); these are the pure functions it
 * uses to translate handler returns / thrown exceptions into a
 * `ToolResultClass`.
 */

/**
 * Derive the class from a handler return. Explicit `class` on the result
 * takes precedence. Default: `"ok"` on `success: true`, `"recoverable"` on
 * `success: false` (preserves v0.1.x behavior — the model sees the error
 * text and decides).
 */
export function normalizeClass(result: CoreToolResult): ToolResultClass {
  if (result.class) return result.class;
  return result.success ? "ok" : "recoverable";
}

/**
 * Classify a thrown exception. The patterns list is from
 * `settings.tools.unrecoverable_error_patterns`; a match returns
 * `"unrecoverable"` (which halts the turn). Anything else stays
 * `"recoverable"` so the model can react. Pattern strings are compiled with
 * `new RegExp(p)` (so callers can tune flags like `i` in the pattern itself
 * via `(?i)` if their regex engine supports it; Node's does not, so
 * matching is case-sensitive by default — conservative is correct here).
 *
 * Invalid regex strings are silently ignored (they cannot classify as
 * unrecoverable, which is the safe / permissive fallback).
 */
export function classifyException(
  err: unknown,
  patterns: readonly string[],
): ToolResultClass {
  const msg = err instanceof Error ? err.message : String(err);
  for (const src of patterns) {
    try {
      const re = new RegExp(src);
      if (re.test(msg)) return "unrecoverable";
    } catch {
      /* invalid regex — skip */
    }
  }
  return "recoverable";
}
