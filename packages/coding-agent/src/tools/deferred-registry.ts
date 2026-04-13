/**
 * S18 — Deferred-tool registry. Holds tool definitions that are NOT advertised
 * in the default LLM schema but can be promoted onto an active
 * `DynamicToolRegistry` / `ToolHost` when matched by `ToolSearch`.
 *
 * Why: once tool counts cross ~20-30 (LSP + web + tasks + subagent + swarm +
 * MCP servers), broadcasting every schema wastes prompt budget. Defer the
 * rarely-used ones behind a keyword-search surface the model can pull from.
 *
 * The registry is a pure in-memory structure; persistence, cross-session
 * state, and embedding ranking are deferred (see NOTES S18-adjacent).
 */

import type { ToolHandler } from "@oni.bot/core/registry";

export interface DeferredToolDefinition {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  handler: ToolHandler;
  /** Free-form tags for future category-filtering; currently unused by the ranker. */
  tags?: readonly string[];
}

export interface RankedTool {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  score: number;
}

/** Minimal target shape. Matches both `DynamicToolRegistry` and `ToolHost`. */
export interface PromotionTarget {
  register(
    name: string,
    handler: ToolHandler,
    opts?: { description?: string; parameters?: Record<string, unknown> },
  ): unknown;
  has(name: string): boolean;
}

/**
 * Pure ranker. Deterministic for a given (query, pool) pair. Scoring:
 *  - Query tokens starting with `+` are required — tools missing the token
 *    in name/description are filtered out.
 *  - Remaining tokens each add 1 to the score if present anywhere in
 *    `name + " " + description`.
 *  - Zero-score tools are dropped.
 *  - Ties broken alphabetically on `name`.
 */
export function rankTools(query: string, pool: readonly DeferredToolDefinition[]): RankedTool[] {
  const tokens = tokenize(query);
  if (tokens.length === 0) return [];
  const required = tokens.filter((t) => t.required).map((t) => t.term);
  const optional = tokens.filter((t) => !t.required).map((t) => t.term);
  const all = [...required, ...optional];

  const hits: RankedTool[] = [];
  for (const t of pool) {
    const hay = (t.name + " " + t.description).toLowerCase();
    if (required.some((req) => !hay.includes(req))) continue;
    let score = 0;
    for (const tok of all) {
      if (hay.includes(tok)) score += 1;
    }
    if (score > 0) {
      hits.push({
        name: t.name,
        description: t.description,
        parameters: t.parameters,
        score,
      });
    }
  }
  hits.sort((a, b) => b.score - a.score || a.name.localeCompare(b.name));
  return hits;
}

function tokenize(raw: string): Array<{ term: string; required: boolean }> {
  return raw
    .toLowerCase()
    .split(/[\s,]+/)
    .map((t) => t.trim())
    .filter((t) => t.length > 0)
    .map((t) => (t.startsWith("+") ? { term: t.slice(1), required: true } : { term: t, required: false }))
    .filter((t) => t.term.length > 0);
}

export class DeferredToolRegistry {
  private readonly defs = new Map<string, DeferredToolDefinition>();

  add(def: DeferredToolDefinition): this {
    this.defs.set(def.name, def);
    return this;
  }

  has(name: string): boolean {
    return this.defs.has(name);
  }

  get(name: string): DeferredToolDefinition | undefined {
    return this.defs.get(name);
  }

  list(): string[] {
    return Array.from(this.defs.keys()).sort();
  }

  /**
   * Remove a deferred entry without promoting it. Returns true when a
   * removal happened. Use-case: a source that owns a batch of deferred
   * tools (e.g. an MCP server) disconnects and wants to reclaim pool
   * budget — previously the entries would linger behind.
   */
  delete(name: string): boolean {
    return this.defs.delete(name);
  }

  size(): number {
    return this.defs.size;
  }

  search(query: string, opts: { max_results?: number } = {}): RankedTool[] {
    const ranked = rankTools(query, Array.from(this.defs.values()));
    const max = Math.max(1, Math.min(25, opts.max_results ?? 5));
    return ranked.slice(0, max);
  }

  /**
   * Register the deferred tool on a passed-in target (usually the active
   * `DynamicToolRegistry` or `ToolHost`), and remove it from the deferred
   * pool. Idempotent: re-calling on a target that already has the tool
   * just no-ops. Returns true on a successful move, false when the name
   * isn't in the pool.
   */
  promote(name: string, target: PromotionTarget): boolean {
    const def = this.defs.get(name);
    if (!def) return false;
    if (!target.has(name)) {
      target.register(name, def.handler, {
        description: def.description,
        parameters: def.parameters,
      });
    }
    this.defs.delete(name);
    return true;
  }
}
