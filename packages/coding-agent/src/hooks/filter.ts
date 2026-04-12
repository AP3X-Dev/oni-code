/**
 * S06 — Hook matcher. Drops specs whose `onlyOnRoles` / `matcher.tool` /
 * `matcher.path` don't match the current context BEFORE we spawn a
 * subprocess. Matcher-before-spawn is one of S06's listed architecture
 * preferences (spec §Architecture Preferences).
 *
 * Non-tool events (UserPromptSubmit / TurnStart / etc.) typically won't
 * supply `ctx.tool` or `ctx.path`. In that case tool/path matchers are
 * SKIPPED — the event is assumed to apply. `onlyOnRoles` always applies.
 */

import type { AgentRoleLike } from "../types.js";
import { globMatch } from "../permissions/rules.js";
import type { HookSpec } from "./types.js";

export interface FilterContext {
  agent_role: AgentRoleLike;
  /** The tool name, when dispatching a tool event. */
  tool?: string;
  /** The resolved path argument, when dispatching a tool event. */
  path?: string;
}

function matchesAny(patterns: string | string[], value: string): boolean {
  const arr = Array.isArray(patterns) ? patterns : [patterns];
  if (arr.length === 0) return true;
  for (const p of arr) if (globMatch(p, value)) return true;
  return false;
}

export function filterHooksForContext(
  specs: HookSpec[],
  ctx: FilterContext,
): HookSpec[] {
  const out: HookSpec[] = [];
  for (const s of specs) {
    if (s.onlyOnRoles && s.onlyOnRoles.length > 0) {
      if (!s.onlyOnRoles.includes(ctx.agent_role)) continue;
    }
    // Tool/path matchers apply ONLY when we're dispatching a tool event
    // (ctx.tool is supplied). Non-tool events (UserPromptSubmit, TurnStart,
    // etc.) pass the matcher unconditionally — the user writes matchers to
    // narrow tool dispatch, not lifecycle events. (Spec §Filter.)
    if (ctx.tool !== undefined && s.matcher?.tool !== undefined) {
      if (!matchesAny(s.matcher.tool, ctx.tool)) continue;
    }
    if (ctx.tool !== undefined && s.matcher?.path !== undefined) {
      // matcher.path on a tool event with no resolved path arg → drop
      // (conservative, mirrors S05 rule semantics).
      if (ctx.path === undefined) continue;
      if (!matchesAny(s.matcher.path, ctx.path)) continue;
    }
    out.push(s);
  }
  return out;
}
