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

function errorMessage(e: unknown): string {
  return (e as Error).message ?? String(e);
}

function isTransportClosedMessage(msg: string): boolean {
  return msg.startsWith("EMCP_TRANSPORT_CLOSED") || /\bEPIPE\b/.test(msg);
}

function disconnectedMessage(serverId: string): string {
  return `EMCP_DISCONNECTED: ${serverId}`;
}

function normalizeClientFailure(serverId: string, entry: Entry, e: unknown): string {
  const msg = errorMessage(e);
  if (!isTransportClosedMessage(msg)) return msg;
  entry.connected = false;
  return disconnectedMessage(serverId);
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

  // ---------------------------------------------------------- Slice E — views

  /** Expose the internal entry map to in-module view machinery. */
  _getEntry(id: string): Entry | undefined {
    return this.entries.get(id);
  }

  /**
   * Slice E — create a read-only view that shares the parent bridge's
   * subprocesses with a subagent's `DeferredToolRegistry`. The view
   * registers `mcp_<server>_<tool>` handlers in the child registry
   * that forward to the parent's client at call time. Ownership stays
   * with the parent — `view.disconnect(id)` is a no-op at the parent
   * level; `parent.disconnect(id)` makes child handlers return
   * `EMCP_DISCONNECTED`.
   *
   * An optional `permissionCheck` gates every child tool call before
   * the forward. Returns false → the handler surfaces
   * `EMCP_PERMISSION_DENIED` without touching the parent.
   */
  view(opts: McpBridgeViewOpts): McpBridgeView {
    return new McpBridgeView(this, opts);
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
    try {
      return await entry.client.listResources();
    } catch (e) {
      const msg = normalizeClientFailure(id, entry, e);
      if (msg === disconnectedMessage(id)) return [];
      throw new Error(msg);
    }
  }

  async readResource(id: string, uri: string): Promise<McpReadResourceResult> {
    const entry = this.entries.get(id);
    if (!entry || !entry.connected) {
      throw new Error(`EMCP_DISCONNECTED: ${id}`);
    }
    try {
      return await entry.client.readResource(uri);
    } catch (e) {
      throw new Error(normalizeClientFailure(id, entry, e));
    }
  }

  /**
   * S19c — list prompts exposed by a connected server.
   */
  async listPrompts(id: string): Promise<McpPromptDefinition[]> {
    const entry = this.entries.get(id);
    if (!entry || !entry.connected) return [];
    try {
      return await entry.client.listPrompts();
    } catch (e) {
      const msg = normalizeClientFailure(id, entry, e);
      if (msg === disconnectedMessage(id)) return [];
      throw new Error(msg);
    }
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
    try {
      return await entry.client.getPrompt(name, args);
    } catch (e) {
      throw new Error(normalizeClientFailure(id, entry, e));
    }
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
        const msg = normalizeClientFailure(serverId, entry, e);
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

// ---------------------------------------------------------- Slice E — view

export type McpPermissionCheck = (args: {
  server_id: string;
  tool: string;
  args: Record<string, unknown>;
}) => Promise<boolean> | boolean;

export interface McpBridgeViewOpts {
  /**
   * Subagent's deferred-tool registry. The view registers
   * `mcp_<server>_<tool>` entries with handlers that forward to the
   * parent's underlying client.
   */
  childDeferred: DeferredToolRegistry;
  /**
   * Optional permission gate evaluated before every forwarded call.
   * Returning false (or a falsey promise) surfaces
   * `EMCP_PERMISSION_DENIED` without touching the parent. Tagged
   * `op: "mcp_call"` in PermissionManager terms — callers can wrap.
   */
  permissionCheck?: McpPermissionCheck;
}

/**
 * Slice E — subagent-facing read-only view of an `McpBridge`. Shares
 * the parent's subprocesses; maintains its own deferred-tool entries
 * in a child registry. Implements the same read surface the runtime
 * consumes (`listServers/listTools/listResources/readResource/list
 * Prompts/getPrompt/setElicitationListener/resolveElicitation`) so
 * drop-in substitution at `runtime.mcpBridge` works without special-
 * casing for subagents.
 */
export class McpBridgeView {
  private readonly ownedNames: string[] = [];

  constructor(
    private readonly parent: McpBridge,
    private readonly opts: McpBridgeViewOpts,
  ) {
    this.syncTools();
  }

  /**
   * Register (or re-register) every tool currently known to the parent
   * into the child's deferred registry. Idempotent: skips names
   * already present. Callers re-run after the parent auto-reconnects
   * so new tools flow through — for now, the factory invokes only at
   * child creation.
   */
  syncTools(): void {
    for (const serverSpec of this.parent.listServers()) {
      for (const tool of this.parent.listTools(serverSpec.id)) {
        const fqn = `mcp_${serverSpec.id}_${tool.name}`;
        if (this.opts.childDeferred.has(fqn)) continue;
        this.opts.childDeferred.add({
          name: fqn,
          description: tool.description,
          parameters: tool.inputSchema,
          handler: this.makeChildHandler(serverSpec.id, tool.name),
          tags: ["mcp", serverSpec.id, "view"],
        });
        this.ownedNames.push(fqn);
      }
    }
  }

  private makeChildHandler(serverId: string, toolName: string) {
    return async (
      args: Record<string, unknown>,
    ): Promise<import("../tools/read.js").CoreToolResult> => {
      const fqn = `mcp_${serverId}_${toolName}`;
      // SC-4 — permission gate. Denied calls never touch the parent.
      if (this.opts.permissionCheck) {
        let ok: boolean;
        try {
          ok = await this.opts.permissionCheck({ server_id: serverId, tool: toolName, args });
        } catch (e) {
          const msg = `EMCP_PERMISSION_ERROR: ${(e as Error).message ?? String(e)}`;
          return { tool_name: fqn, success: false, output: msg, error: msg, class: "recoverable" };
        }
        if (!ok) {
          const msg = `EMCP_PERMISSION_DENIED: ${serverId}/${toolName}`;
          return { tool_name: fqn, success: false, output: msg, error: msg, class: "recoverable" };
        }
      }
      const entry = this.parent._getEntry(serverId);
      if (!entry || !entry.connected) {
        const msg = `EMCP_DISCONNECTED: ${serverId}`;
        return { tool_name: fqn, success: false, output: msg, error: msg, class: "recoverable" };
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
        const msg = normalizeClientFailure(serverId, entry, e);
        return { tool_name: fqn, success: false, output: msg, error: msg, class: "recoverable" };
      }
    };
  }

  // ------------------------ Read passthroughs (forward to parent) ---------

  listServers(): Array<{ id: string; tool_count: number }> {
    return this.parent.listServers();
  }

  listTools(id: string): McpToolDefinition[] {
    return this.parent.listTools(id);
  }

  async listResources(id: string): Promise<McpResourceDefinition[]> {
    return this.parent.listResources(id);
  }

  async readResource(id: string, uri: string): Promise<McpReadResourceResult> {
    return this.parent.readResource(id, uri);
  }

  async listPrompts(id: string): Promise<McpPromptDefinition[]> {
    return this.parent.listPrompts(id);
  }

  async getPrompt(
    id: string,
    name: string,
    args?: Record<string, unknown>,
  ): Promise<McpGetPromptResult> {
    return this.parent.getPrompt(id, name, args);
  }

  /**
   * Elicitation forwards to the parent's registry. Subagents don't run
   * their own elicitation UI — the parent answers. Setting the
   * listener here overwrites the parent's, which may not be what a
   * nested runtime wants; callers prefer to set the listener on the
   * parent directly.
   */
  setElicitationListener(
    cb: ((event: ElicitationPromptEvent) => void) | null,
  ): void {
    this.parent.setElicitationListener(cb);
  }

  resolveElicitation(
    prompt_id: string,
    response: unknown,
  ): { ok: true } | { error: "unknown_prompt_id" } {
    return this.parent.resolveElicitation(prompt_id, response);
  }

  pendingElicitationCount(): number {
    return this.parent.pendingElicitationCount();
  }

  // ------------------------ Ownership-respecting disconnect/close ---------

  /**
   * SC-2 — subagent-scoped disconnect. Removes the view's child
   * deferred entries for `id` only; does NOT tear down the parent's
   * subprocess. Subsequent `parent.listTools(id)` still returns the
   * tools.
   */
  async disconnect(id: string): Promise<void> {
    const prefix = `mcp_${id}_`;
    const toDelete = this.ownedNames.filter((n) => n.startsWith(prefix));
    for (const n of toDelete) this.opts.childDeferred.delete(n);
    for (let i = this.ownedNames.length - 1; i >= 0; i--) {
      if (this.ownedNames[i]!.startsWith(prefix)) this.ownedNames.splice(i, 1);
    }
  }

  /**
   * Clear every child entry the view owns. Parent subprocesses are
   * untouched — call `parent.close()` or `parent.disconnect(id)`
   * to tear those down.
   */
  async close(): Promise<void> {
    for (const n of this.ownedNames) this.opts.childDeferred.delete(n);
    this.ownedNames.length = 0;
  }

  /** Number of deferred entries currently owned by this view. */
  ownedToolCount(): number {
    return this.ownedNames.length;
  }
}
