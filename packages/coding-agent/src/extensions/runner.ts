import { EventEmitter } from "node:events";
import type { ExtensionAPI, ExtensionContext, ExtensionEventHandler, ExtensionEventType, ToolResult, ToolSchema } from "../types.js";
import type { ToolHost } from "../tool-host.js";
import type { SlashRegistry, SlashCommand } from "../slash-commands/registry.js";

type ExtensionRecord = {
  name: string;
  sourcePath: string;
  tools: string[];
  commands: string[];
  handlers: Map<ExtensionEventType, ExtensionEventHandler[]>;
};

export type ExtensionHostEvents = {
  /** Emitted after any extension hook throws. */
  extension_error: [{ extension: string; event: string; error: string }];
  /** Emitted after a successful load/unload; callers can re-render help, refresh tool lists, etc. */
  extensions_changed: [];
};

export type ToolCallBlock = { block: true; reason: string };
export type ToolCallEventResult = void | ToolCallBlock | { block?: false };
export type ToolResultOverride = void | { content?: string; is_error?: boolean };

/**
 * ExtensionHost — runtime container for loaded extensions. Replaces pi's
 * `ExtensionRunner` (see advisor-log D10 naming rules).
 *
 * Responsibilities:
 *   - Hold per-extension state (tools, commands, lifecycle handlers).
 *   - Provide an ExtensionAPI to each extension's setup() function.
 *   - Dispatch lifecycle events with error isolation — one throw doesn't
 *     silence other extensions.
 *   - tool_call: first handler that returns { block: true, reason } blocks
 *     the call. Other handlers run regardless.
 *   - tool_result: first handler that returns { content?, is_error? }
 *     overrides the result.
 */
export class ExtensionHost extends EventEmitter {
  private readonly extensions = new Map<string, ExtensionRecord>();

  constructor(
    private readonly deps: {
      toolHost: ToolHost;
      slashRegistry?: SlashRegistry;
    },
  ) {
    super();
  }

  list(): string[] {
    return [...this.extensions.keys()];
  }

  hasExtension(name: string): boolean {
    return this.extensions.has(name);
  }

  /** Invoke an extension's default setup() with a scoped ExtensionAPI. */
  async load(name: string, sourcePath: string, setup: (api: ExtensionAPI) => unknown | Promise<unknown>): Promise<void> {
    if (this.extensions.has(name)) {
      // First-wins on name collision (per PRP §14 — with a warning).
      this.emit("extension_error", {
        extension: name,
        event: "load",
        error: `extension name "${name}" already loaded from ${this.extensions.get(name)?.sourcePath}; ignoring ${sourcePath}`,
      });
      return;
    }

    const record: ExtensionRecord = {
      name,
      sourcePath,
      tools: [],
      commands: [],
      handlers: new Map(),
    };
    const api = this.makeApi(record);
    try {
      await setup(api);
    } catch (e) {
      this.emit("extension_error", {
        extension: name,
        event: "setup",
        error: (e as Error).message ?? String(e),
      });
      // Roll back anything partial so we don't leak registrations on setup-failure.
      this.cleanup(record);
      return;
    }
    this.extensions.set(name, record);
    this.emit("extensions_changed");
  }

  /** Remove an extension and all of its registrations. */
  async unload(name: string): Promise<void> {
    const record = this.extensions.get(name);
    if (!record) return;
    this.cleanup(record);
    this.extensions.delete(name);
    this.emit("extensions_changed");
  }

  async reload(
    name: string,
    sourcePath: string,
    setup: (api: ExtensionAPI) => unknown | Promise<unknown>,
  ): Promise<void> {
    await this.unload(name);
    await this.load(name, sourcePath, setup);
  }

  /**
   * Dispatch a generic lifecycle event to every registered handler.
   * Handler throws are captured as `extension_error` events; siblings keep
   * running. Aggregate return handling (block / override) is done by
   * `dispatchToolCall` / `dispatchToolResult` variants below.
   */
  async dispatch(event: ExtensionEventType, payload: unknown, ctx: ExtensionContext): Promise<void> {
    for (const record of this.extensions.values()) {
      const handlers = record.handlers.get(event) ?? [];
      for (const handler of handlers) {
        try {
          await handler(payload, ctx);
        } catch (e) {
          this.emit("extension_error", {
            extension: record.name,
            event,
            error: (e as Error).message ?? String(e),
          });
        }
      }
    }
  }

  /**
   * Dispatch a `tool_call` hook. Returns the first block decision (if any);
   * all handlers run regardless so they can side-effect (logging, metrics).
   */
  async dispatchToolCall(
    payload: { name: string; args: Record<string, unknown> },
    ctx: ExtensionContext,
  ): Promise<ToolCallBlock | undefined> {
    let block: ToolCallBlock | undefined;
    for (const record of this.extensions.values()) {
      const handlers = record.handlers.get("tool_call") ?? [];
      for (const handler of handlers) {
        try {
          const result = (await handler(payload, ctx)) as ToolCallEventResult;
          if (!block && result && typeof result === "object" && "block" in result && result.block === true) {
            block = result as ToolCallBlock;
          }
        } catch (e) {
          this.emit("extension_error", {
            extension: record.name,
            event: "tool_call",
            error: (e as Error).message ?? String(e),
          });
        }
      }
    }
    return block;
  }

  /**
   * Dispatch a `tool_result` hook. Returns the first override (if any).
   */
  async dispatchToolResult(
    payload: { name: string; result: ToolResult },
    ctx: ExtensionContext,
  ): Promise<{ content?: string; is_error?: boolean } | undefined> {
    let override: { content?: string; is_error?: boolean } | undefined;
    for (const record of this.extensions.values()) {
      const handlers = record.handlers.get("tool_result") ?? [];
      for (const handler of handlers) {
        try {
          const result = (await handler(payload, ctx)) as ToolResultOverride;
          if (!override && result && typeof result === "object" && ("content" in result || "is_error" in result)) {
            override = result;
          }
        } catch (e) {
          this.emit("extension_error", {
            extension: record.name,
            event: "tool_result",
            error: (e as Error).message ?? String(e),
          });
        }
      }
    }
    return override;
  }

  // ------------------------------------------------------------------

  private makeApi(record: ExtensionRecord): ExtensionAPI {
    // eslint-disable-next-line @typescript-eslint/no-this-alias -- closure uses `host` across API methods
    const host = this;
    return {
      register_tool(tool) {
        if (host.deps.toolHost.has(tool.name)) {
          host.emit("extension_error", {
            extension: record.name,
            event: "register_tool",
            error: `tool "${tool.name}" already registered — ignoring`,
          });
          return;
        }
        host.deps.toolHost.register(
          tool.name,
          async (args) => {
            const r = await tool.execute(args);
            return r as unknown as import("@oni.bot/core/registry").ToolResult;
          },
          { description: tool.description, parameters: tool.parameters as unknown as Record<string, unknown> },
        );
        record.tools.push(tool.name);
      },
      register_command(cmd) {
        if (!host.deps.slashRegistry) return;
        const slashCmd: SlashCommand = {
          name: cmd.name,
          description: cmd.description,
          handler: async (args) => {
            await cmd.handler(args.length > 0 ? args.split(/\s+/) : []);
            return { text: `/${cmd.name} ran` };
          },
        };
        host.deps.slashRegistry.register(slashCmd);
        record.commands.push(cmd.name);
      },
      on(event, handler) {
        const list = record.handlers.get(event) ?? [];
        list.push(handler);
        record.handlers.set(event, list);
      },
    };
  }

  private cleanup(record: ExtensionRecord): void {
    for (const toolName of record.tools) {
      this.deps.toolHost.unregister(toolName);
    }
    record.tools.length = 0;
    if (this.deps.slashRegistry) {
      for (const cmdName of record.commands) {
        this.deps.slashRegistry.unregister(cmdName);
      }
    }
    record.commands.length = 0;
    record.handlers.clear();
  }
}

/** Used by register_tool to avoid importing the internal core type everywhere. */
void (0 as unknown as ToolSchema);
