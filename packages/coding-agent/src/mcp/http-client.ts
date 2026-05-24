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
  ServerRequestHandler,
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
  /**
   * Mcp-Session-Id captured from the first response that carried one
   * (typically the `initialize` response). Echoed on every subsequent
   * request per the Streamable HTTP spec. Lost on `close()` —
   * reconnection means a fresh handshake.
   */
  private sessionId: string | null = null;
  /** Slice D — handler for server-originated requests received on SSE. */
  private serverRequestHandler: ServerRequestHandler | null = null;

  constructor(private readonly opts: McpHttpClientOpts) {}

  setServerRequestHandler(handler: ServerRequestHandler | null): void {
    this.serverRequestHandler = handler;
  }

  /** Test/diagnostic accessor for the captured session id. */
  get currentSessionId(): string | null {
    return this.sessionId;
  }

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

  private markTransportClosed(reason: string): void {
    if (this.closed) return;
    this.closed = true;
    this.opts.onClose?.(reason);
  }

  private ensureReady(): void {
    if (this.closed) throw new Error("EMCP_TRANSPORT_CLOSED: client already closed");
    if (!this._initialized) throw new Error("EMCP_INVALID_ARG: not initialized");
  }

  private buildHeaders(): Record<string, string> {
    const h: Record<string, string> = {
      "content-type": "application/json",
      // Both response shapes are acceptable — server picks per-request.
      accept: "application/json, text/event-stream",
      ...(this.opts.headers ?? {}),
    };
    if (this.sessionId) h["mcp-session-id"] = this.sessionId;
    return h;
  }

  private captureSessionId(res: Response): void {
    if (this.sessionId) return;
    const sid = res.headers.get("mcp-session-id");
    if (sid) this.sessionId = sid;
  }

  /**
   * Drain a `text/event-stream` response and return the JSON-RPC
   * `result` (or throw `EMCP_RPC_ERROR`) for the frame whose `id`
   * matches the original request. Intermediate frames without `id`
   * (server-originated notifications such as `notifications/progress`
   * or future `elicitation/create`) are silently dropped — Slice D
   * routes elicitation to a dedicated hook.
   */
  private async consumeSse(res: Response, requestId: number, method: string): Promise<unknown> {
    const reader = res.body?.getReader();
    if (!reader) {
      throw new Error(`EMCP_PROTOCOL_ERROR: ${method} SSE response had no body`);
    }
    const decoder = new TextDecoder();
    let buf = "";
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) {
          throw new Error(
            `EMCP_PROTOCOL_ERROR: ${method} SSE stream ended without matching response id`,
          );
        }
        buf += decoder.decode(value, { stream: true });
        let nn: number;
        while ((nn = buf.indexOf("\n\n")) >= 0) {
          const block = buf.slice(0, nn);
          buf = buf.slice(nn + 2);
          // Concatenate `data:` lines per SSE spec (multi-line payload).
          let data = "";
          for (const line of block.split(/\r?\n/)) {
            if (line.startsWith("data:")) data += line.slice(5).replace(/^ /, "");
          }
          if (!data) continue;
          let frame: {
            id?: number;
            method?: string;
            params?: unknown;
            result?: unknown;
            error?: { message?: string };
          };
          try {
            frame = JSON.parse(data) as typeof frame;
          } catch {
            // Skip malformed frames — could be a comment / heartbeat.
            continue;
          }
          // Slice D — server-originated request: id present + method present.
          // Route to handler asynchronously and POST the response back when it
          // resolves; do NOT block SSE drain since the eventual response to
          // our original request may still be queued behind further frames.
          if (
            typeof frame.id === "number" &&
            typeof frame.method === "string" &&
            frame.id !== requestId
          ) {
            void this.handleInboundRequest(frame.id, frame.method, frame.params);
            continue;
          }
          if (frame.id === undefined || frame.id !== requestId) {
            // Notification (no id) or unrelated correlation — drop.
            continue;
          }
          if (frame.error) {
            throw new Error(`EMCP_RPC_ERROR: ${frame.error.message ?? "unknown"}`);
          }
          return frame.result;
        }
      }
    } finally {
      try {
        await reader.cancel();
      } catch {
        /* */
      }
    }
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
      const msg = `EMCP_TRANSPORT_ERROR: ${err.message}`;
      this.markTransportClosed(msg);
      throw new Error(msg);
    }
    clearTimeout(timer);
    if (!res.ok) {
      throw new Error(`EMCP_TRANSPORT_ERROR: HTTP ${res.status}`);
    }
    this.captureSessionId(res);
    const ct = (res.headers.get("content-type") ?? "").toLowerCase();
    if (ct.includes("text/event-stream")) {
      return this.consumeSse(res, id, method);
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
  /**
   * Slice D — inbound server-originated request. Resolved value is
   * POSTed back to the same endpoint as a JSON-RPC `result`; thrown
   * errors POST a JSON-RPC `error` frame. If no handler is registered,
   * `method_not_found` is returned per JSON-RPC §5.1.
   */
  private async handleInboundRequest(id: number, method: string, params: unknown): Promise<void> {
    const handler = this.serverRequestHandler;
    let envelope: Record<string, unknown>;
    if (!handler) {
      envelope = {
        jsonrpc: "2.0",
        id,
        error: { code: -32601, message: `method_not_found: ${method}` },
      };
    } else {
      try {
        const result = await handler(method, params);
        envelope = { jsonrpc: "2.0", id, result: result ?? null };
      } catch (e) {
        envelope = {
          jsonrpc: "2.0",
          id,
          error: { code: -32000, message: (e as Error).message ?? String(e) },
        };
      }
    }
    if (this.closed) return;
    try {
      await fetch(this.opts.url, {
        method: "POST",
        body: JSON.stringify(envelope),
        headers: this.buildHeaders(),
      });
    } catch {
      /* server may have torn down — surface only if a future call fails */
    }
  }

  private async notify(method: string, params: unknown): Promise<void> {
    if (this.closed) return;
    const body = JSON.stringify({ jsonrpc: "2.0", method, params });
    try {
      const res = await fetch(this.opts.url, {
        method: "POST",
        body,
        headers: this.buildHeaders(),
      });
      // Servers may also assign the session id on the first call after
      // initialize — capture either way.
      this.captureSessionId(res);
    } catch {
      /* fire-and-forget */
    }
  }
}
