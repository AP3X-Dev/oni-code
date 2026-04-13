/**
 * Slice C.2 — Streamable HTTP MCP client (immediate-JSON path).
 *
 * Implements the MCP 2025-03-26 "Streamable HTTP" transport over the
 * native `fetch`. A single POST per JSON-RPC request to the configured
 * server URL; the server replies either:
 *   - `application/json` — immediate body carrying the RPC response
 *     (this slice — C.2),
 *   - `text/event-stream` — long-lived SSE stream of one or more
 *     `data: <json>` frames (deferred to Slice C.3).
 *
 * Notifications (no `id` field) are POSTed and the body is discarded;
 * MCP servers reply 202 Accepted.
 *
 * `Mcp-Session-Id` header round-tripping (server may return an id on
 * `initialize`; the client echoes it on subsequent requests) is added
 * in Slice C.3 alongside the SSE response path.
 */

import type {
  McpCallContent,
  McpCallResult,
  McpClient,
  McpGetPromptResult,
  McpInitializeResult,
  McpPromptDefinition,
  McpReadResourceResult,
  McpResourceContent,
  McpResourceDefinition,
  McpToolDefinition,
} from "./client.js";

export interface McpHttpClientOpts {
  /** Endpoint URL, e.g. `https://example.com/mcp`. */
  url: string;
  /** Static headers added to every request (auth tokens, etc.). */
  headers?: Record<string, string>;
  /** Per-request timeout. Default 15 s. */
  requestTimeoutMs?: number;
  /**
   * Fired when the transport closes due to an unrecoverable error
   * (network drop, server tear-down). Not fired by an explicit
   * `close()` call. Symmetric with `McpStdioClientOpts.onClose`.
   */
  onClose?: (reason: string) => void;
}

export class McpHttpClient implements McpClient {
  private nextId = 1;
  private closed = false;
  private _initialized = false;

  constructor(private readonly opts: McpHttpClientOpts) {}

  get initialized(): boolean {
    return this._initialized;
  }

  async initialize(): Promise<McpInitializeResult> {
    if (this._initialized) {
      throw new Error("EMCP_INVALID_ARG: already initialized");
    }
    const result = (await this.request("initialize", {
      protocolVersion: "2025-03-26",
      capabilities: { tools: {} },
      clientInfo: { name: "oni-code", version: "0.2.0" },
    })) as McpInitializeResult;
    // Notifications/initialized — fire-and-forget; server returns 202.
    await this.notify("notifications/initialized", {});
    this._initialized = true;
    return result;
  }

  async listTools(): Promise<McpToolDefinition[]> {
    this.ensureReady();
    const result = (await this.request("tools/list", {})) as {
      tools?: McpToolDefinition[];
    };
    return Array.isArray(result.tools) ? result.tools : [];
  }

  async callTool(name: string, args: Record<string, unknown>): Promise<McpCallResult> {
    this.ensureReady();
    const result = (await this.request("tools/call", { name, arguments: args })) as {
      content?: McpCallContent[];
      isError?: boolean;
    };
    return {
      content: Array.isArray(result.content) ? result.content : [],
      isError: result.isError === true,
    };
  }

  async listResources(): Promise<McpResourceDefinition[]> {
    this.ensureReady();
    const result = (await this.request("resources/list", {})) as {
      resources?: McpResourceDefinition[];
    };
    return Array.isArray(result.resources) ? result.resources : [];
  }

  async readResource(uri: string): Promise<McpReadResourceResult> {
    this.ensureReady();
    const result = (await this.request("resources/read", { uri })) as {
      contents?: McpResourceContent[];
    };
    return { contents: Array.isArray(result.contents) ? result.contents : [] };
  }

  async listPrompts(): Promise<McpPromptDefinition[]> {
    this.ensureReady();
    const result = (await this.request("prompts/list", {})) as {
      prompts?: McpPromptDefinition[];
    };
    return Array.isArray(result.prompts) ? result.prompts : [];
  }

  async getPrompt(
    name: string,
    args?: Record<string, unknown>,
  ): Promise<McpGetPromptResult> {
    this.ensureReady();
    const payload: Record<string, unknown> = { name };
    if (args) payload.arguments = args;
    const result = (await this.request("prompts/get", payload)) as McpGetPromptResult;
    return {
      ...(result.description !== undefined ? { description: result.description } : {}),
      messages: Array.isArray(result.messages) ? result.messages : [],
    };
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
  }

  // ------------------------------------------------------------------ internals

  private ensureReady(): void {
    if (this.closed) throw new Error("EMCP_TRANSPORT_CLOSED: client already closed");
    if (!this._initialized) throw new Error("EMCP_INVALID_ARG: not initialized");
  }

  private buildHeaders(): Record<string, string> {
    return {
      "content-type": "application/json",
      // We accept either response shape so streaming-capable servers can
      // upgrade us when C.3 lands without a re-handshake.
      accept: "application/json, text/event-stream",
      ...(this.opts.headers ?? {}),
    };
  }

  /**
   * POST a JSON-RPC request and resolve with the `result` field. Throws
   * `EMCP_RPC_ERROR` on a JSON-RPC error envelope, `EMCP_TIMEOUT` on
   * abort, `EMCP_TRANSPORT_ERROR` on network failure,
   * `EMCP_PROTOCOL_ERROR` on a malformed body or unsupported
   * content-type (the SSE branch is added in C.3).
   */
  private async request(method: string, params: unknown): Promise<unknown> {
    if (this.closed) throw new Error("EMCP_TRANSPORT_CLOSED");
    const id = this.nextId++;
    const body = JSON.stringify({ jsonrpc: "2.0", id, method, params });
    const timeoutMs = this.opts.requestTimeoutMs ?? 15_000;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let res: Response;
    try {
      res = await fetch(this.opts.url, {
        method: "POST",
        body,
        headers: this.buildHeaders(),
        signal: controller.signal,
      });
    } catch (e) {
      clearTimeout(timer);
      const err = e as Error;
      if (err.name === "AbortError" || /aborted/i.test(err.message)) {
        throw new Error(`EMCP_TIMEOUT: ${method} after ${timeoutMs}ms`);
      }
      throw new Error(`EMCP_TRANSPORT_ERROR: ${err.message}`);
    }
    clearTimeout(timer);
    if (!res.ok) {
      throw new Error(`EMCP_TRANSPORT_ERROR: HTTP ${res.status}`);
    }
    const ct = (res.headers.get("content-type") ?? "").toLowerCase();
    if (ct.includes("text/event-stream")) {
      // Slice C.3 lands the SSE branch. Until then, surface a clear
      // protocol error so callers know to upgrade.
      throw new Error(`EMCP_PROTOCOL_ERROR: text/event-stream response not supported until Slice C.3`);
    }
    if (!ct.includes("application/json")) {
      throw new Error(`EMCP_PROTOCOL_ERROR: unsupported content-type ${ct}`);
    }
    let payload: { id?: number; result?: unknown; error?: { message?: string } };
    try {
      payload = (await res.json()) as typeof payload;
    } catch (e) {
      throw new Error(`EMCP_PROTOCOL_ERROR: malformed body: ${(e as Error).message}`);
    }
    if (payload.error) {
      throw new Error(`EMCP_RPC_ERROR: ${payload.error.message ?? "unknown"}`);
    }
    return payload.result;
  }

  /**
   * POST a notification (no id). Body is discarded; MCP servers reply
   * 202 Accepted. Failures are swallowed — notifications are
   * fire-and-forget by design (RFC 2119 SHOULD on the server side).
   */
  private async notify(method: string, params: unknown): Promise<void> {
    if (this.closed) return;
    const body = JSON.stringify({ jsonrpc: "2.0", method, params });
    try {
      await fetch(this.opts.url, {
        method: "POST",
        body,
        headers: this.buildHeaders(),
      });
    } catch {
      /* fire-and-forget */
    }
  }
}
