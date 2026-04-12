import { minimatch } from "minimatch";
import type { ThinkingLevel } from "./types.js";

const THINKING_LEVELS = new Set<ThinkingLevel>([
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
]);

export type ModelRecord = {
  provider: string;
  id: string;
  /** `true` when the id looks like an undated alias (`claude-sonnet`) rather than a dated snapshot (`claude-sonnet-20260101`). */
  isAlias: boolean;
  /** Optional capability flags sourced from models.json or provider registry. */
  capabilities?: {
    reasoning?: boolean;
    maxThinkingLevel?: ThinkingLevel;
  };
};

export type ParsedPattern = {
  provider: string | undefined;
  model: string;
  thinking: ThinkingLevel | undefined;
};

/**
 * Parse a model pattern `[provider/]model[:thinking_level]`.
 * The right-most colon is consumed as the thinking-level split only when the
 * suffix is a recognized level. This lets model ids that legitimately
 * contain colons (rare but possible) survive.
 */
export function parseModelPattern(raw: string): ParsedPattern {
  if (!raw) return { provider: undefined, model: "", thinking: undefined };

  let body = raw;
  let thinking: ThinkingLevel | undefined;
  const colonIdx = body.lastIndexOf(":");
  if (colonIdx >= 0) {
    const suffix = body.slice(colonIdx + 1);
    if (THINKING_LEVELS.has(suffix as ThinkingLevel)) {
      thinking = suffix as ThinkingLevel;
      body = body.slice(0, colonIdx);
    }
  }

  let provider: string | undefined;
  const slashIdx = body.indexOf("/");
  if (slashIdx >= 0) {
    provider = body.slice(0, slashIdx);
    body = body.slice(slashIdx + 1);
  }

  return { provider, model: body, thinking };
}

function modelsAreEqual(a: ModelRecord, b: ModelRecord): boolean {
  return a.provider === b.provider && a.id === b.id;
}

function looksLikeAlias(id: string): boolean {
  // Dated snapshots look like `-YYYYMMDD` or `-YYYY-MM-DD`.
  return !/-\d{6,8}$/.test(id) && !/\d{4}-\d{2}-\d{2}/.test(id);
}

function matchesPattern(pattern: string, candidate: string): boolean {
  if (pattern === candidate) return true;
  if (pattern.includes("*") || pattern.includes("?") || pattern.includes("[")) {
    return minimatch(candidate, pattern);
  }
  // Partial substring match — pi convention for shorthands like `sonnet`.
  return candidate.toLowerCase().includes(pattern.toLowerCase());
}

/**
 * Find all models matching the pattern. Respects provider filter if present.
 */
export function expandPattern(registry: readonly ModelRecord[], pattern: string): ModelRecord[] {
  const parsed = parseModelPattern(pattern);
  const out: ModelRecord[] = [];
  for (const m of registry) {
    if (parsed.provider && !matchesPattern(parsed.provider, m.provider)) continue;
    if (!matchesPattern(parsed.model, m.id)) continue;
    out.push(m);
  }
  // Dedupe by (provider,id).
  const seen = new Set<string>();
  return out.filter((m) => {
    const k = `${m.provider}/${m.id}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

export type ResolveResult =
  | { kind: "ok"; model: ModelRecord; thinking: ThinkingLevel; fuzzy?: true }
  | { kind: "ambiguous"; candidates: ModelRecord[] }
  | { kind: "not-found" };

/**
 * Resolve a single model pattern to exactly one model record.
 *
 * Selection rules:
 *   - Exact provider/id match wins over partial/glob.
 *   - Among partial matches, undated aliases beat dated snapshots.
 *   - If still multiple candidates remain → ambiguous.
 *   - Thinking level is clamped to the model's capability (or 'off' when the
 *     model has `reasoning: false`).
 */
export function resolveModel(
  registry: readonly ModelRecord[],
  pattern: string,
  defaultThinking: ThinkingLevel,
): ResolveResult {
  const parsed = parseModelPattern(pattern);
  const candidates = expandPattern(registry, pattern);
  if (candidates.length === 0) return { kind: "not-found" };

  // Exact hit short-circuit.
  const exact = candidates.find(
    (m) =>
      (!parsed.provider || m.provider === parsed.provider) &&
      m.id === parsed.model,
  );
  if (exact) {
    return { kind: "ok", model: exact, thinking: clampThinking(exact, parsed.thinking ?? defaultThinking) };
  }

  // Prefer aliases when we have a mixed list.
  const aliases = candidates.filter((m) => m.isAlias);
  const workingSet = aliases.length > 0 ? aliases : candidates;
  if (workingSet.length === 1) {
    return {
      kind: "ok",
      model: workingSet[0] as ModelRecord,
      thinking: clampThinking(workingSet[0] as ModelRecord, parsed.thinking ?? defaultThinking),
      fuzzy: true,
    };
  }
  return { kind: "ambiguous", candidates: workingSet };
}

function clampThinking(model: ModelRecord, requested: ThinkingLevel): ThinkingLevel {
  if (model.capabilities?.reasoning === false) return "off";
  const cap = model.capabilities?.maxThinkingLevel;
  if (!cap) return requested;
  const order: ThinkingLevel[] = ["off", "minimal", "low", "medium", "high", "xhigh"];
  return order.indexOf(requested) > order.indexOf(cap) ? cap : requested;
}

export { modelsAreEqual };
