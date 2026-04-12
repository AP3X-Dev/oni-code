/**
 * S05 — sensitive pattern detector. Runs AFTER rule matching and bumps a
 * non-deny decision to `prompt` unless an explicit `allow` rule already
 * matched. Extensible via `settings.permissions.sensitive_paths_extend`.
 *
 * For the `bash` tool, `parseBashSafety` hits of severity `fatal` or
 * `destructive` surface as sensitive (prefixed `bash:<detector-name>`). The
 * permission layer treats those as advisory — actual command refusal still
 * lives in the bash safety parser (S04); this is the permission-side
 * defense-in-depth (PRP §Out-of-scope inversion).
 */

import type { SafetyResult } from "../tools/bash-safety.js";
import { extractPathArg, globMatch } from "./rules.js";

export const BUILTIN_SENSITIVE_PATTERNS: readonly string[] = [
  "**/.ssh/**",
  "**/.env*",
  "**/.aws/**",
  "**/credentials*",
  "**/*.key",
  "**/*.pem",
  "**/*.pfx",
  "**/*.p12",
  "**/.oni/**",
];

export function detectSensitive(
  _tool: string,
  args: unknown,
  extraPatterns: readonly string[] = [],
  bashSafety?: SafetyResult,
): string[] {
  const hits: string[] = [];
  const path = extractPathArg(args);
  if (typeof path === "string") {
    const all = [...BUILTIN_SENSITIVE_PATTERNS, ...extraPatterns];
    for (const p of all) {
      if (globMatch(p, path)) hits.push(p);
    }
  }
  if (bashSafety && bashSafety.hits.length > 0) {
    for (const h of bashSafety.hits) {
      if (h.severity === "fatal" || h.severity === "destructive") {
        hits.push(`bash:${h.name}`);
      }
    }
  }
  return hits;
}
