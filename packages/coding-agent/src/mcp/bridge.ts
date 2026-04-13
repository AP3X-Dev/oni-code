/**
 * S19-minimal — McpBridge. Owns a `Map<server_id, McpStdioClient>` and a
 * reference to the passed-in `DeferredToolRegistry`. On `connect`, lists the
 * server's tools and registers each as a deferred entry named
 * `mcp_<server_id>_<tool.name>`. Each registered handler routes back to the
 * owning client via `callTool`.
 */

import { randomUUID } from "node:crypto";
import { DeferredToolRegistry } from "../tools/deferred-registry.js";
import {
  McpStdioClient,
  type McpStdioClientOpts,
} from "./stdio-client.js";
import { McpHttpClient, type McpHttpClientOpts } from "./http-client.js";
import type {
  McpClient,
  McpToolDefinition,
  McpResourceDefinition,
  McpReadResourceResult,
  McpPromptDefinition,
  McpGetPromptResult,
} from "./client.js";

export interface McpReconnectPolicy {
  /** Set false to explicitly disable reconnect. Default: undefined → no reconnect. */
  enabled?: boolean;
  /** First backoff delay. Default 500 ms. */
  initialDelayMs?: number;
  /** Maximum backoff cap. Default 30 000 ms. */
  maxDelayMs?: number;
  /** Max attempts before giving up. Default `Infinity`. */
  maxAttempts?: number;
}

export interface McpStdioServerSpec {
  id: string;
  /** Default — omit `transport` for back-compat with pre-Slice-C specs. */
  transport?: "stdio";
  command: string;
  args?: readonly string[];
  env?: Record<string, string>;
  cwd?: string;
  requestTimeoutMs?: number;
  /**
   * Opt-in reconnect on unexpected transport close. When `enabled: true`,
   * the bridge schedules reconnects with exponential backoff; on success,
   * re-lists tools and registers any new ones as deferred.
   */
  reconnect?: McpReconnectPolicy;
}

export interface McpHttpServerSpec {
  id: string;
  transport: "http";
  /** Endpoint URL (Streamable HTTP — single POST per JSON-RPC request). */
  url: string;
  /** Static request headers (auth tokens, API keys, etc.). */
  headers?: Record<string, string>;
  requestTimeoutMs?: number;
  reconnect?: McpReconnectPolicy;
}

/**
 * Discriminated union over the supported MCP transports. Default is
 * stdio (the historical S19-minimal surface — `transport` field was
 * absent), so existing callers keep compiling unchanged.
 */
export type McpServerSpec = McpStdioServerSpec | McpHttpServerSpec;

function isHttpSpec(spec: McpServerSpec): spec is McpHttpServerSpec {
  return spec.transport === "http";
}

const ID_PATTERN = /^[A-Za-z0-9_-]+$/;

/** Slice D — server-originated elicitation prompt surfaced through the bridge. */
export interface ElicitationPromptEvent {
  /** The MCP server id that issued the elicitation (matches `McpServerSpec.id`). */
  server_id: string;
  /** Bridge-generated correlation id. Echo back via `resolveElicitation`. */
  prompt_id: string;
  /** JSON-RPC method, typically `"elicitation/create"`. */
  method: string;
  /** JSON-RPC params verbatim from the server. */
  params: unknown;
}

interface PendingElicitation {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
  server_id: string;
}

export interface McpBridgeOpts {
  /**
   * Slice D — fired when a server elicits a prompt. The bridge holds the
   * resolver in a pending registry; the host must eventually call
   * `resolveElicitation(prompt_id, response)` (or let it time out).
   */
  onElicitationPrompt?: (event: ElicitationPromptEvent) => void;
  /**
   * Default per-elicitation timeout. Default 5 min. On expiry, the
   * server receives a JSON-RPC error envelope and the prompt is
   * dropped from the registry.
   */
  elicitationTimeoutMs?: number;
}

interface Entry {
  spec: McpServerSpec;
  client: McpClient;
  tools: McpToolDefinition[];
  /** Fully-qualified tool names (`mcp_<id>_<name>`) this server owns. */
  registered: string[];
  connected: boolean;
  /** True once the caller has explicitly asked to tear this server down. */
  closing: boolean;
  /** Outstanding reconnect timer, if any. */
  reconnectTimer: NodeJS.Timeout | null;
  /** Current reconnect attempt count (resets on successful reconnect). */
  reconnectAttempt: number;
}

export class McpBridge {
  private readonly entries = new Map<string, Entry>();
  /** Slice D — pending elicitations awaiting a `resolveElicitation` call. */
  private readonly elicitations = new Map<string, PendingElicitation>();
  private readonly elicitationTimeoutMs: number;

  /** Set lazily by `setElicitationListener` if not provided in opts. */
  private elicitationListener: ((event: ElicitationPromptEvent) => void) | null;

  constructor(
    private readonly deferred: DeferredToolRegistry,
    private readonly opts: McpBridgeOpts = {},
  ) {
    this.elicitationTimeoutMs = Math.max(1000, opts.elicitationTimeoutMs ?? 5 * 60_000);
    this.elicitationListener = opts.onElicitationPrompt ?? null;
  }

  /**
   * Replace the elicitation listener after construction. Lets the
   * runtime wire its own emit channel without forcing the caller to
   * pre-construct the bridge with a runtime reference.
   */
  setElicitationListener(cb: ((event: ElicitationPromptEvent) => void) | null): void {
    this.elicitationListener = cb;
  }

  async connect(spec: McpServerSpec): Promise<{ tools: string[] }> {
    if (!ID_PATTERN.test(spec.id)) {
      throw new Error(`EMCP_INVALID_ARG: server id must match ${ID_PATTERN}`);
    }
    if (this.entries.has(spec.id)) {
      throw new Error(`EMCP_INVALID_ARG: server '${spec.id}' already connected`);
    }
    const { client, tools } = await this.spawnAndHandshake(spec);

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
    this.entries.set(spec.id, {
      spec,
      client,
      tools,
      registered,
      connected: true,
      closing: false,
      reconnectTimer: null,
      reconnectAttempt: 0,
    });
    return { tools: registered };
  }

  /**
   * Construct a client + initialize + list tools. Wires the `onClose` hook
   * that triggers reconnect when the caller opted in. Shared between
   * `connect` and the reconnect loop.
   */
  private async spawnAndHandshake(
    spec: McpServerSpec,
  ): Promise<{ client: McpClient; tools: McpToolDefinition[] }> {
    const onClose = (reason: string) => this.handleTransportClose(spec.id, reason);
    let client: McpClient;
    if (isHttpSpec(spec)) {
      const httpOpts: McpHttpClientOpts = { url: spec.url, onClose };
      if (spec.headers) httpOpts.headers = spec.headers;
      if (spec.requestTimeoutMs) httpOpts.requestTimeoutMs = spec.requestTimeoutMs;
      client = new McpHttpClient(httpOpts);
    } else {
      const stdioOpts: McpStdioClientOpts = { command: spec.command, onClose };
      if (spec.args) stdioOpts.args = spec.args;
      if (spec.env) stdioOpts.env = spec.env;
      if (spec.cwd) stdioOpts.cwd = spec.cwd;
      if (spec.requestTimeoutMs) stdioOpts.requestTimeoutMs = spec.requestTimeoutMs;
      client = new McpStdioClient(stdioOpts);
    }
    // Slice D — wire the server-request handler before initialize so the
    // server may elicit during the handshake (rare, but spec-permitted).
    client.setServerRequestHandler((method, params) =>
      this.handleServerRequest(spec.id, method, params),
    );
    try {
      await client.initialize();
    } catch (e) {
      await client.close();
      throw new Error(`EMCP_CONNECT_FAILED: ${spec.id}: ${(e as Error).message}`);
    }
    let tools: McpToolDefinition[];
    try {
      tools = await client.listTools();
    } catch (e) {
      await client.close();
      throw new Error(`EMCP_CONNECT_FAILED: ${spec.id} tools/list: ${(e as Error).message}`);
    }
    return { client, tools };
  }

  // ---------------------------------------------------------- Slice D — elicitation

  /**
   * Server-originated request dispatcher. Currently only
   * `elicitation/create` is surfaced; other methods reply with
   * JSON-RPC method_not_found via the client's error path.
   */
  private handleServerRequest(
    server_id: string,
    method: string,
    params: unknown,
  ): Promise<unknown> {
    if (method !== "elicitation/create") {
      return Promise.reject(new Error(`method_not_found: ${method}`));
    }
    return new Promise<unknown>((resolve, reject) => {
      const prompt_id = `eli-${randomUUID()}`;
      const timer = setTimeout(() => {
        this.elicitations.delete(prompt_id);
        reject(new Error("EMCP_ELICITATION_TIMEOUT"));
      }, this.elicitationTimeoutMs);
      timer.unref?.();
      this.elicitations.set(prompt_id, { resolve, reject, timer, server_id });
      // Surface to the host. Guard against host callback exceptions so they
      // don't propagate back into the server's response path.
      if (this.elicitationListener) {
        try {
          this.elicitationListener({ server_id, prompt_id, method, params });
        } catch {
          /* host callback errors must not poison server-response routing */
        }
      }
    });
  }

  /**
   * Resolve a previously surfaced elicitation. Returns
   * `{ ok: true }` on a successful match or
   * `{ error: "unknown_prompt_id" }` when no pending entry exists
   * (timed out or never issued). Calling this with a
   * server-error-shaped response is the host's contract — pass an
   * `Error` instance to surface a JSON-RPC error to the server.
   */
  resolveElicitation(
    prompt_id: string,
    response: unknown,
  ): { ok: true } | { error: "unknown_prompt_id" } {
    const e = this.elicitations.get(prompt_id);
    if (!e) return { error: "unknown_prompt_id" };
    this.elicitations.delete(prompt_id);
    clearTimeout(e.timer);
    if (response instanceof Error) {
      e.reject(response);
    } else {
      e.resolve(response);
    }
    return { ok: true };
  }

  /** Number of pending elicitations — for diagnostics + tests. */
  pendingElicitationCount(): number {
    return this.elicitations.size;
  }

  private handleTransportClose(id: string, _reason: string): void {
    const entry = this.entries.get(id);
    if (!entry || entry.closing) return;
    entry.connected = false;
    const policy = entry.spec.reconnect;
    if (!policy || policy.enabled !== true) return;
    this.scheduleReconnect(id);
  }

  private scheduleReconnect(id: string): void {
    const entry = this.entries.get(id);
    if (!entry || entry.closing) return;
    const policy = entry.spec.reconnect;
    if (!policy || policy.enabled !== true) return;
    const attempt = entry.reconnectAttempt;
    const maxAttempts = policy.maxAttempts ?? Number.POSITIVE_INFINITY;
    if (attempt >= maxAttempts) return;
    const initial = Math.max(10, policy.initialDelayMs ?? 500);
    const max = Math.max(initial, policy.maxDelayMs ?? 30_000);
    const delay = Math.min(max, initial * Math.pow(2, attempt));
    if (entry.reconnectTimer) clearTimeout(entry.reconnectTimer);
    entry.reconnectTimer = setTimeout(() => {
      entry.reconnectTimer = null;
      void this.attemptReconnect(id);
    }, delay);
    entry.reconnectTimer.unref?.();
  }

  private async attemptReconnect(id: string): Promise<void> {
    const entry = this.entries.get(id);
    if (!entry || entry.closing) return;
    entry.reconnectAttempt += 1;
    try {
      const { client, tools } = await this.spawnAndHandshake(entry.spec);
      // Register any tools that weren't previously advertised.
      for (const t of tools) {
        const fqn = `mcp_${id}_${t.name}`;
        if (!entry.registered.includes(fqn) && !this.deferred.has(fqn)) {
          this.deferred.add({
            name: fqn,
            description: t.description,
            parameters: t.inputSchema,
            handler: this.makeHandler(id, t.name),
            tags: ["mcp", id],
          });
          entry.registered.push(fqn);
        }
      }
      entry.client = client;
      entry.tools = tools;
      entry.connected = true;
      entry.reconnectAttempt = 0;
    } catch {
      // Back off and try again until maxAttempts.
      this.scheduleReconnect(id);
    }
  }

  async disconnect(id: string): Promise<void> {
    const entry = this.entries.get(id);
    if (!entry) return;
    entry.closing = true;
    entry.connected = false;
    if (entry.reconnectTimer) {
      clearTimeout(entry.reconnectTimer);
      entry.reconnectTimer = null;
    }
    // Slice D — abort any pending elicitations for this server.
    for (const [pid, p] of this.elicitations) {
      if (p.server_id !== id) continue;
      clearTimeout(p.timer);
      p.reject(new Error("EMCP_DISCONNECTED"));
      this.elicitations.delete(pid);
    }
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
