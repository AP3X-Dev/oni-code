/**
 * S06 — Hook response parser. Translates a `RunShellCommandResult` into a
 * `ParsedHookResponse` the engine can act on.
 *
 * Rules (spec §Response parser):
 *   - `timed_out === true`:
 *       fail_mode `"log"` → error (reason includes `"timed_out"`)
 *       fail_mode `"block"` → block (timeouts opt-in escalation)
 *   - `exit_code === 2` → block ("hook_exited_2" + optional stderr preview)
 *   - `exit_code === 0`:
 *       empty stdout → allow
 *       stdout starts with `{` → JSON.parse
 *           parse error → error (reason: "parse_error: ..."); fail_mode
 *             decides at engine level whether this escalates
 *           `{block: true, reason}` → block with that reason
 *           else → allow (carry `emit` list through when present)
 *       other stdout → allow (treat stdout as info)
 *   - any other exit code → error (engine's fail_mode escalates to blocker
 *     when "block")
 */

import type { ParsedHookResponse, RunShellCommandResult, HookFailMode } from "./types.js";

function truncate(s: string | undefined, n = 200): string {
  if (!s) return "";
  return s.length > n ? s.slice(0, n) + "..." : s;
}

export function parseHookResponse(
  result: RunShellCommandResult,
  failMode: HookFailMode,
): ParsedHookResponse {
  // 1) Timeouts take precedence over exit_code (which is null on kill).
  if (result.timed_out === true) {
    const base: ParsedHookResponse = {
      outcome: failMode === "block" ? "block" : "error",
      reason: `timed_out${result.signal ? `:${result.signal}` : ""}`,
      timed_out: true,
    };
    if (result.exit_code !== null && result.exit_code !== undefined) {
      base.exit_code = result.exit_code;
    }
    return base;
  }

  const code = result.exit_code;

  // 2) Exit 2 — the CC veto convention. Block regardless of stdout.
  if (code === 2) {
    const stderrPreview = truncate(result.stderr.trim());
    return {
      outcome: "block",
      reason: `hook_exited_2${stderrPreview ? `: ${stderrPreview}` : ""}`,
      exit_code: 2,
    };
  }

  // 3) Exit 0 — parse stdout for structured response.
  if (code === 0) {
    const stdout = result.stdout.trim();
    if (stdout.length === 0) {
      return { outcome: "allow", exit_code: 0 };
    }
    if (stdout.startsWith("{")) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(stdout);
      } catch (e) {
        return {
          outcome: "error",
          reason: `parse_error: ${(e as Error).message}`,
          exit_code: 0,
        };
      }
      if (typeof parsed === "object" && parsed !== null) {
        const obj = parsed as Record<string, unknown>;
        const out: ParsedHookResponse = { outcome: "allow", exit_code: 0 };
        if (Array.isArray(obj.emit)) {
          const emitList: Array<{ name: string; payload: Record<string, unknown> }> = [];
          for (const item of obj.emit as unknown[]) {
            if (typeof item === "object" && item !== null) {
              const e = item as Record<string, unknown>;
              if (typeof e.name === "string") {
                const payload =
                  typeof e.payload === "object" && e.payload !== null
                    ? (e.payload as Record<string, unknown>)
                    : {};
                emitList.push({ name: e.name, payload });
              }
            }
          }
          if (emitList.length > 0) out.emit = emitList;
        }
        if (obj.block === true) {
          out.outcome = "block";
          if (typeof obj.reason === "string") {
            out.reason = obj.reason;
          } else {
            out.reason = "hook_blocked";
          }
        }
        return out;
      }
      // JSON but not an object — permissive.
      return { outcome: "allow", exit_code: 0 };
    }
    // Non-JSON stdout — log-only.
    return { outcome: "allow", exit_code: 0 };
  }

  // 4) Any other exit code — error. Engine escalates on failMode:"block".
  const stderrPreview = truncate(result.stderr.trim());
  return {
    outcome: "error",
    reason: `hook_exit_${code ?? "null"}${stderrPreview ? `: ${stderrPreview}` : ""}`,
    ...(code !== null && code !== undefined ? { exit_code: code } : {}),
  };
}
