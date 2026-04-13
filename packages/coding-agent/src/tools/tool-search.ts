/**
 * S18 — ToolSearch tool. Model-facing surface over `DeferredToolRegistry`.
 *
 * Query forms (resolved in priority order):
 *   1. `select:<name>[,<name>...]` — explicit name resolution; missing names
 *      are returned in the `missing` field. No ranking.
 *   2. Free text / `+token` — tokenized ranking via `rankTools` helper.
 *
 * Side-effect: every returned tool is promoted onto the `target` registry
 * (`DynamicToolRegistry` or `ToolHost`). The next LLM request sees the
 * promoted tools in its advertised schema.
 */

import type {
  DeferredToolRegistry,
  PromotionTarget,
  RankedTool,
} from "./deferred-registry.js";
import type { CoreToolResult } from "./read.js";

export type ToolSearchDeps = {
  registry: () => DeferredToolRegistry | null;
  target: () => PromotionTarget | null;
};

export const TOOL_SEARCH_PARAMETERS = {
  type: "object" as const,
  properties: {
    query: {
      type: "string",
      description:
        "Keyword search; use 'select:name1,name2' to fetch specific tools by name, or '+token' to require a term.",
    },
    max_results: {
      type: "integer",
      minimum: 1,
      maximum: 25,
      description: "Cap on returned tools. Default 5, max 25.",
    },
  },
  required: ["query"],
  additionalProperties: false,
};

function toolError(msg: string): CoreToolResult {
  return {
    tool_name: "ToolSearch",
    success: false,
    output: msg,
    error: msg,
    class: "recoverable",
  };
}

export function makeToolSearchTool(deps: ToolSearchDeps) {
  return async (args: Record<string, unknown>): Promise<CoreToolResult> => {
    const registry = deps.registry();
    const target = deps.target();
    if (!registry || !target) {
      return toolError("tool-search: deps not wired");
    }
    const query = typeof args.query === "string" ? args.query.trim() : "";
    if (!query) {
      return toolError("EINVALID_ARG: query is required");
    }
    const max_results =
      typeof args.max_results === "number" && Number.isFinite(args.max_results)
        ? Math.max(1, Math.min(25, Math.floor(args.max_results)))
        : 5;

    let tools: RankedTool[] = [];
    const missing: string[] = [];

    if (query.toLowerCase().startsWith("select:")) {
      const names = query
        .slice("select:".length)
        .split(",")
        .map((n) => n.trim())
        .filter((n) => n.length > 0);
      for (const name of names) {
        const def = registry.get(name);
        if (def) {
          tools.push({
            name: def.name,
            description: def.description,
            parameters: def.parameters,
            score: 1,
          });
        } else {
          missing.push(name);
        }
      }
      tools = tools.slice(0, max_results);
    } else {
      tools = registry.search(query, { max_results });
    }

    const promoted: string[] = [];
    for (const t of tools) {
      if (registry.promote(t.name, target)) {
        promoted.push(t.name);
      }
    }

    const payload: {
      tools: Array<{ name: string; description: string; parameters: Record<string, unknown>; score?: number }>;
      missing?: string[];
      promoted: string[];
    } = {
      tools: tools.map((t) => ({
        name: t.name,
        description: t.description,
        parameters: t.parameters,
        score: t.score,
      })),
      promoted,
    };
    if (missing.length > 0) payload.missing = missing;

    return {
      tool_name: "ToolSearch",
      success: true,
      output: JSON.stringify(payload),
      class: "ok",
    };
  };
}
