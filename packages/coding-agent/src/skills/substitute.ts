/**
 * S07 — argument substitution for skill bodies.
 *
 * Semantics:
 *   - Each entry in `spec`: value = provided[name] ?? spec.default. If
 *     neither present, push `name` into `missing_required` (fatal at
 *     Skill-tool dispatch; caller returns ESKILL_MISSING_ARG).
 *   - Every `${name}` token in `body` is replaced by the resolved value
 *     (replace-all).
 *   - Provided args not declared in `spec` are surfaced as `unknown_args`
 *     (warning; non-fatal).
 *
 * No Turing-complete templating; no nested expressions; no escapes.
 */

import type { ArgumentSpec } from "./types.js";

export interface SubstituteResult {
  substituted: string;
  missing_required: string[];
  unknown_args: string[];
  applied: Record<string, string>;
}

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function substituteArguments(
  body: string,
  spec: readonly ArgumentSpec[] | undefined,
  provided: Record<string, string> | undefined,
): SubstituteResult {
  const result: SubstituteResult = {
    substituted: body,
    missing_required: [],
    unknown_args: [],
    applied: {},
  };

  const specNames = new Set<string>((spec ?? []).map((s) => s.name));
  const resolved: Record<string, string> = {};

  for (const entry of spec ?? []) {
    const supplied = provided?.[entry.name];
    if (typeof supplied === "string") {
      resolved[entry.name] = supplied;
    } else if (typeof entry.default === "string") {
      resolved[entry.name] = entry.default;
    } else {
      result.missing_required.push(entry.name);
    }
  }

  // Surface unknown args.
  if (provided) {
    for (const name of Object.keys(provided)) {
      if (!specNames.has(name)) result.unknown_args.push(name);
    }
  }

  if (result.missing_required.length > 0) {
    // Still record resolved map (caller may want to show partials).
    result.applied = { ...resolved };
    return result;
  }

  let out = body;
  for (const [name, value] of Object.entries(resolved)) {
    const token = new RegExp(`\\$\\{${escapeRegex(name)}\\}`, "g");
    out = out.replace(token, value);
  }

  result.substituted = out;
  result.applied = { ...resolved };
  return result;
}
