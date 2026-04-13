/**
 * S19-minimal — McpBridge. Owns a `Map<server_id, McpStdioClient>` and a
 * reference to the passed-in `DeferredToolRegistry`. On `connect`, lists the
 * server's tools and registers each as a deferred entry named
 * `mcp_<server_id>_<tool.name>`. Each registered handler routes back to the
 * owning client via `callTool`.
 */

import { DeferredToolRegistry } from "../tools/deferred-registry.js";
import {
  McpStdioClient,
  type McpStdioClientOpts,
  type McpToolDefinition,
  type McpResourceDefinition,
  type McpReadResourceResult,
  type McpPromptDefinition,
  type McpGetPromptResult,
} from "./stdio-client.js";

export interface McpServerSpec {
  id: string;
  command: string;
  args?: readonly string[];
  env?: Record<string, string>;
  cwd?: string;
  requestTimeoutMs?: number;
}

const ID_PATTERN = /^[A-Za-z0-9_-]+$/;

interface Entry {
  spec: McpServerSpec;
  client: McpStdioClient;
  tools: McpToolDefinition[];
  /** Fully-qualified tool names (`mcp_<id>_<name>`) this server owns. */
  registered: string[];
  connected: boolean;
}

export class McpBridge {
  private readonly entries = new Map<string, Entry>();

  constructor(private readonly deferred: DeferredToolRegistry) {}

  async connect(spec: McpServerSpec): Promise<{ tools: string[] }> {
    if (!ID_PATTERN.test(spec.id)) {
      throw new Error(`EMCP_INVALID_ARG: server id must match ${ID_PATTERN}`);
    }
    if (this.entries.has(spec.id)) {
      throw new Error(`EMCP_INVALID_ARG: server '${spec.id}' already connected`);
    }
    const clientOpts: McpStdioClientOpts = {
      command: spec.command,
    };
    if (spec.args) clientOpts.args = spec.args;
    if (spec.env) clientOpts.env = spec.env;
    if (spec.cwd) clientOpts.cwd = spec.cwd;
    if (spec.requestTimeoutMs) clientOpts.requestTimeoutMs = spec.requestTimeoutMs;
    const client = new McpStdioClient(clientOpts);
    try {
      await client.initialize();
    } catch (e) {
      await client.close();
      throw new Error(
        `EMCP_CONNECT_FAILED: ${spec.id}: ${(e as Error).message}`,
      );
    }
    let tools: McpToolDefinition[];
    try {
      tools = await client.listTools();
    } catch (e) {
      await client.close();
      throw new Error(
        `EMCP_CONNECT_FAILED: ${spec.id} tools/list: ${(e as Error).message}`,
      );
    }
    const registered: string[] = [];
    for (const t of tools) {
      const fqn = `mcp_${spec.id}_${t.name}`;
      this.deferred.add({
        name: fqn,
        description: t.description,
        parameters: t.inputSchema,
        handler: this.makeHandler(spec.id, t.name),
        tags: ["mcp", spec.id],
      });
      registered.push(fqn);
    }
    this.entries.set(spec.id, { spec, client, tools, registered, connected: true });
    return { tools: registered };
  }

  async disconnect(id: string): Promise<void> {
    const entry = this.entries.get(id);
    if (!entry) return;
    entry.connected = false;
    await entry.client.close();
    // Drop any deferred-pool entries this server still owned (not yet
    // promoted). Promoted entries stay — their handler closures return
    // EMCP_DISCONNECTED on subsequent calls.
    for (const fqn of entry.registered) {
      this.deferred.delete(fqn);
    }
    this.entries.delete(id);
  }

  listServers(): Array<{ id: string; tool_count: number }> {
    const out: Array<{ id: string; tool_count: number }> = [];
    for (const e of this.entries.values()) {
      out.push({ id: e.spec.id, tool_count: e.tools.length });
    }
    return out;
  }

  listTools(id: string): McpToolDefinition[] {
    const entry = this.entries.get(id);
    if (!entry) return [];
    return entry.tools.slice();
  }

  /**
   * S19b — list resources exposed by a connected server. Lazy: fetches live
   * from the server each call (resources can change at runtime). Returns []
   * for an unknown/disconnected id.
   */
  async listResources(id: string): Promise<McpResourceDefinition[]> {
    const entry = this.entries.get(id);
    if (!entry || !entry.connected) return [];
    return entry.client.listResources();
  }

  async readResource(id: string, uri: string): Promise<McpReadResourceResult> {
    const entry = this.entries.get(id);
    if (!entry || !entry.connected) {
      throw new Error(`EMCP_DISCONNECTED: ${id}`);
    }
    return entry.client.readResource(uri);
  }

  /**
   * S19c — list prompts exposed by a connected server.
   */
  async listPrompts(id: string): Promise<McpPromptDefinition[]> {
    const entry = this.entries.get(id);
    if (!entry || !entry.connected) return [];
    return entry.client.listPrompts();
  }

  async getPrompt(
    id: string,
    name: string,
    args?: Record<string, unknown>,
  ): Promise<McpGetPromptResult> {
    const entry = this.entries.get(id);
    if (!entry || !entry.connected) {
      throw new Error(`EMCP_DISCONNECTED: ${id}`);
    }
    return entry.client.getPrompt(name, args);
  }

  async close(): Promise<void> {
    const ids = Array.from(this.entries.keys());
    for (const id of ids) {
      await this.disconnect(id);
    }
  }

  // ------------------------------------------------------------------ internals

  private makeHandler(serverId: string, toolName: string) {
    // Closure captures `this` so it can resolve the current entry at call time
    // (supports reconnect in a future slice without handler rebind).
    return async (args: Record<string, unknown>): Promise<import("../tools/read.js").CoreToolResult> => {
      const entry = this.entries.get(serverId);
      const fqn = `mcp_${serverId}_${toolName}`;
      if (!entry || !entry.connected) {
        const msg = `EMCP_DISCONNECTED: ${serverId}`;
        return {
          tool_name: fqn,
          success: false,
          output: msg,
          error: msg,
          class: "recoverable",
        };
      }
      try {
        const res = await entry.client.callTool(toolName, args);
        const text = res.content.map((c) => c.text).join("");
        return {
          tool_name: fqn,
          success: !res.isError,
          output: text,
          class: res.isError ? "recoverable" : "ok",
          ...(res.isError ? { error: text } : {}),
        };
      } catch (e) {
        const msg = (e as Error).message ?? String(e);
        return {
          tool_name: fqn,
          success: false,
          output: msg,
          error: msg,
          class: "recoverable",
        };
      }
    };
  }
}
