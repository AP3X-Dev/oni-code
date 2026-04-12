/**
 * S05 — rule matcher + inline minimal glob.
 *
 * Glob semantics (POSIX-flavored):
 *   `**`  — matches any characters including `/`
 *   `*`   — matches any characters EXCEPT `/`
 *   `?`   — matches a single non-`/` character
 *   anything else is literal
 *
 * Paths are normalized to forward slashes for matching. Windows native paths
 * (`C:\foo\bar`) match cleanly against `**`-rooted patterns once normalized.
 */

import type { Rule, EvaluationContext } from "../types.js";

// ---------------------------------------------------------------------------
// Glob
// ---------------------------------------------------------------------------

function escapeRegex(s: string): string {
  return s.replace(/[.+^${}()|[\]\\]/g, "\\$&");
}

export function globToRegex(pattern: string): RegExp {
  let out = "";
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i]!;
    if (ch === "*") {
      if (pattern[i + 1] === "*") {
        // `**` — any including separators
        out += ".*";
        i += 1;
        // Swallow a following `/` so `**/x` still matches `x` at root.
        if (pattern[i + 1] === "/") i += 1;
      } else {
        out += "[^/]*";
      }
    } else if (ch === "?") {
      out += "[^/]";
    } else if (ch === "/") {
      out += "/";
    } else {
      out += escapeRegex(ch);
    }
  }
  return new RegExp("^" + out + "$");
}

function normalizePath(p: string): string {
  return p.replace(/\\/g, "/");
}

export function globMatch(pattern: string, value: string): boolean {
  try {
    return globToRegex(normalizePath(pattern)).test(normalizePath(value));
  } catch {
    return false;
  }
}

function matchesAny(patterns: string | string[] | undefined, value: string): boolean {
  if (patterns === undefined) return true;
  const arr = Array.isArray(patterns) ? patterns : [patterns];
  if (arr.length === 0) return true;
  for (const p of arr) if (globMatch(p, value)) return true;
  return false;
}

// ---------------------------------------------------------------------------
// Path extraction from tool args
// ---------------------------------------------------------------------------

const PATH_KEYS = ["path", "file_path", "file", "target"] as const;

export function extractPathArg(args: unknown): string | undefined {
  if (typeof args !== "object" || args === null) return undefined;
  const o = args as Record<string, unknown>;
  for (const k of PATH_KEYS) {
    const v = o[k];
    if (typeof v === "string" && v.length > 0) return v;
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Rule matcher
// ---------------------------------------------------------------------------

function compileRegex(src: string): RegExp | null {
  try {
    return new RegExp(src);
  } catch {
    return null;
  }
}

export function matchesRule(rule: Rule, ctx: EvaluationContext): boolean {
  // Roles
  if (rule.roles && rule.roles.length > 0) {
    if (!rule.roles.includes(ctx.agent_role)) return false;
  }
  // Tool
  if (rule.tool !== undefined) {
    if (!matchesAny(rule.tool, ctx.tool)) return false;
  }
  // Path — only evaluated if rule specifies it. When rule demands a path but
  // the args carry none, the rule does NOT match (conservative).
  if (rule.path !== undefined) {
    const p = extractPathArg(ctx.args);
    if (p === undefined) return false;
    if (!matchesAny(rule.path, p)) return false;
  }
  // args_match — every listed key/regex must match. Missing key is non-match.
  if (rule.args_match !== undefined) {
    const argsObj = (typeof ctx.args === "object" && ctx.args !== null) ? (ctx.args as Record<string, unknown>) : {};
    for (const [key, src] of Object.entries(rule.args_match)) {
      const val = argsObj[key];
      if (val === undefined) return false;
      const re = compileRegex(src);
      if (!re) return false;
      if (!re.test(String(val))) return false;
    }
  }
  return true;
}
