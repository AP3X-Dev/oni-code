import { DynamicToolRegistry, type ToolHandler } from "@oni.bot/core/registry";
import type { ToolResultClass } from "./types.js";

export type CoreToolResult = {
  tool_name: string;
  success: boolean;
  output: string;
  error?: string;
  /**
   * S02 — optional classification; see `src/types.ts` `ToolResultClass`.
   * Absent = executor defaults (`ok` on success, `recoverable` on failure).
   */
  class?: ToolResultClass;
  /**
   * S03 — optional partial state update. The tool-executor merges this into
   * the node output state before returning so tools can contribute to
   * graph-observable channels (e.g. `file_freshness`) without going through
   * their own node. Kept generic via `Record<string, unknown>` because
   * `CodingAgentState` isn't visible here (avoid the circular dep).
   */
  state_delta?: Record<string, unknown>;
};

/**
 * Thin wrapper over DynamicToolRegistry that also keeps the raw handler
 * callable by name. Needed because the registry only exposes asNode() /
 * asSchema() externally, and our tool_executor node uses a CodingAgentState
 * shape that differs from the DynamicToolState expected by asNode().
 */
export class ToolHost {
  readonly registry: DynamicToolRegistry;
  private readonly handlers = new Map<string, ToolHandler>();
  private readonly descriptions = new Map<string, string>();

  constructor(registry: DynamicToolRegistry = new DynamicToolRegistry()) {
    this.registry = registry;
  }

  register(
    name: string,
    handler: ToolHandler,
    opts?: { description?: string; parameters?: Record<string, unknown> },
  ): this {
    this.registry.register(name, handler, opts);
    this.handlers.set(name, handler);
    if (opts?.description) this.descriptions.set(name, opts.description);
    return this;
  }

  getHandler(name: string): ToolHandler | undefined {
    return this.handlers.get(name);
  }

  has(name: string): boolean {
    return this.handlers.has(name);
  }

  /** Remove a handler by name from both the registry and our parallel map. */
  unregister(name: string): boolean {
    const had = this.handlers.delete(name);
    this.descriptions.delete(name);
    this.registry.unregister(name);
    return had;
  }

  list(): string[] {
    return Array.from(this.handlers.keys());
  }

  descriptionOf(name: string): string {
    return this.descriptions.get(name) ?? "";
  }
}
