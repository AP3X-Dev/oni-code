/**
 * S19-minimal — Stdio-transport MCP client.
 *
 * Speaks JSON-RPC 2.0 framed with `Content-Length` headers (per the MCP
 * spec). Multiplexes requests by monotonic id. Handshake performs
 * `initialize` + `notifications/initialized`. Exposes typed methods for
 * `tools/list` and `tools/call`. All errors surface with an
 * `EMCP_*` prefix.
 */

import { spawn, type ChildProcess } from "node:child_process";
import { getProcessEnvSnapshot } from "../config.js";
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

// Re-export the shared surface so existing call-sites that import from
// `./stdio-client.js` keep compiling unchanged. New code should import
// the types from `./client.js` directly.
export type {
  McpCallContent,
  McpCallResult,
  McpClient,
  McpGetPromptResult,
  McpInitializeResult,
  McpPromptDefinition,
  McpReadResourceResult,
  McpResourceContent,
  McpResourceDefinition,
  McpServerInfo,
  McpToolDefinition,
  ServerRequestHandler,
} from "./client.js";

export interface McpStdioClientOpts {
  command: string;
  args?: readonly string[];
  env?: Record<string, string>;
  cwd?: string;
  /** Default 15 s. */
  requestTimeoutMs?: number;
  /**
   * Fired when the transport closes unexpectedly (child exit / stdio error).
   * Not fired by an explicit `close()` call. Enables bridge-level reconnect.
   */
  onClose?: (reason: string) => void;
}

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

export class McpStdioClient implements McpClient {
  private child: ChildProcess | null = null;
  private readonly pending = new Map<number, PendingRequest>();
  private nextId = 1;
  private closed = false;
  private _initialized = false;
  private buf = Buffer.alloc(0);
  /** Slice D — handler for server-originated requests. */
  private serverRequestHandler: ServerRequestHandler | null = null;

  constructor(private readonly opts: McpStdioClientOpts) {}

  setServerRequestHandler(handler: ServerRequestHandler | null): void {
    this.serverRequestHandler = handler;
  }

  get initialized(): boolean {
    return this._initialized;
  }

  async initialize(): Promise<McpInitializeResult> {
    if (this._initialized) {
      throw new Error("EMCP_INVALID_ARG: already initialized");
    }
    this.spawnChild();
    const result = (await this.request("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: { tools: {} },
      clientInfo: { name: "oni-code", version: "0.2.0" },
    })) as McpInitializeResult;
    this.notify("notifications/initialized", {});
    this._initialized = true;
    return result;
  }

  async listTools(): Promise<McpToolDefinition[]> {
    this.ensureReady();
    const result = (await this.request("tools/list", {})) as {
      tools: McpToolDefinition[];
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
      resources: McpResourceDefinition[];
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
      prompts: McpPromptDefinition[];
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
    for (const [, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(new Error("EMCP_TRANSPORT_CLOSED: client closing"));
    }
    this.pending.clear();
    const child = this.child;
    this.child = null;
    if (child && child.exitCode === null && !child.signalCode) {
      try {
        child.stdin?.end();
      } catch {
        /* */
      }
      try {
        child.kill();
      } catch {
        /* */
      }
    }
  }

  // ------------------------------------------------------------------ internals

  private ensureReady(): void {
    if (this.closed) throw new Error("EMCP_TRANSPORT_CLOSED: client already closed");
    if (!this.child) throw new Error("EMCP_INVALID_ARG: not initialized");
  }

  private spawnChild(): void {
    const child = spawn(this.opts.command, this.opts.args as string[] ?? [], {
      stdio: ["pipe", "pipe", "pipe"],
      env: this.opts.env ? { ...getProcessEnvSnapshot(), ...this.opts.env } : getProcessEnvSnapshot(),
      cwd: this.opts.cwd,
      windowsHide: true,
    });
    this.child = child;
    child.stdout?.on("data", (chunk: Buffer) => this.onChunk(chunk));
    child.stdout?.on("error", (e) => this.onTransportError(e));
    child.stdin?.on("error", (e) => this.onTransportError(e));
    child.on("error", (e) => this.onTransportError(e));
    child.on("exit", () => this.onTransportError(new Error("EMCP_TRANSPORT_CLOSED: child exited")));
    // Surface stderr lines on the node stderr under a prefix for debugging.
    child.stderr?.on("data", (c: Buffer) => {
      process.stderr.write(`[mcp:${this.opts.command}] ${c.toString("utf8")}`);
    });
  }

  private onTransportError(e: Error): void {
    if (this.closed) return;
    const transportError = normalizeTransportError(e);
    this.closed = true;
    for (const [, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(transportError);
    }
    this.pending.clear();
    this.child = null;
    // Notify subscribers (bridge auto-reconnect hook); guard against
    // user-provided callback exceptions so they don't propagate here.
    if (this.opts.onClose) {
      try {
        this.opts.onClose(transportError.message);
      } catch {
        /* */
      }
    }
  }

  private onChunk(chunk: Buffer): void {
    this.buf = Buffer.concat([this.buf, chunk]);
    for (;;) {
      const headerEnd = this.buf.indexOf("\r\n\r\n");
      if (headerEnd < 0) return;
      const header = this.buf.subarray(0, headerEnd).toString("utf8");
      const m = /Content-Length:\s*(\d+)/i.exec(header);
      if (!m) {
        // Drop malformed header block.
        this.buf = this.buf.subarray(headerEnd + 4);
        continue;
      }
      const len = parseInt(m[1]!, 10);
      const total = headerEnd + 4 + len;
      if (this.buf.length < total) return;
      const body = this.buf.subarray(headerEnd + 4, total).toString("utf8");
      this.buf = this.buf.subarray(total);
      this.onBody(body);
    }
  }

  private onBody(body: string): void {
    let msg: {
      id?: number;
      method?: string;
      params?: unknown;
      result?: unknown;
      error?: { message?: string };
    };
    try {
      msg = JSON.parse(body);
    } catch {
      // Route the protocol error to the most recently issued request to fail it loud.
      // Safer than silent drop; preserves deterministic semantics for the test suite.
      const ids = Array.from(this.pending.keys());
      for (const id of ids) {
        const p = this.pending.get(id);
        if (!p) continue;
        clearTimeout(p.timer);
        this.pending.delete(id);
        p.reject(new Error("EMCP_PROTOCOL_ERROR: malformed body"));
      }
      return;
    }
    // Slice D — server-originated request: id present + method present.
    // Route to the registered handler; reply with result or error frame.
    if (typeof msg.id === "number" && typeof msg.method === "string") {
      void this.handleInboundRequest(msg.id, msg.method, msg.params);
      return;
    }
    if (typeof msg.id !== "number") return; // notification; nothing to correlate.
    const p = this.pending.get(msg.id);
    if (!p) return;
    clearTimeout(p.timer);
    this.pending.delete(msg.id);
    if (msg.error) {
      p.reject(new Error(`EMCP_RPC_ERROR: ${msg.error.message ?? "unknown"}`));
      return;
    }
    p.resolve(msg.result);
  }

  private async handleInboundRequest(
    id: number,
    method: string,
    params: unknown,
  ): Promise<void> {
    const handler = this.serverRequestHandler;
    if (!handler) {
      this.writeFrame({
        jsonrpc: "2.0",
        id,
        error: { code: -32601, message: `method_not_found: ${method}` },
      });
      return;
    }
    try {
      const result = await handler(method, params);
      this.writeFrame({ jsonrpc: "2.0", id, result: result ?? null });
    } catch (e) {
      const message = (e as Error).message ?? String(e);
      this.writeFrame({
        jsonrpc: "2.0",
        id,
        error: { code: -32000, message },
      });
    }
  }

  private request(method: string, params: unknown): Promise<unknown> {
    if (this.closed) return Promise.reject(new Error("EMCP_TRANSPORT_CLOSED"));
    if (!this.child) return Promise.reject(new Error("EMCP_INVALID_ARG: no child process"));
    const id = this.nextId++;
    const timeoutMs = this.opts.requestTimeoutMs ?? 15_000;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`EMCP_TIMEOUT: ${method} after ${timeoutMs}ms`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      if (!this.writeFrame({ jsonrpc: "2.0", id, method, params })) {
        if (this.pending.delete(id)) {
          clearTimeout(timer);
          reject(new Error("EMCP_TRANSPORT_CLOSED: write failed"));
        }
      }
    });
  }

  private notify(method: string, params: unknown): void {
    this.writeFrame({ jsonrpc: "2.0", method, params });
  }

  private writeFrame(msg: Record<string, unknown>): boolean {
    const child = this.child;
    if (
      this.closed ||
      !child ||
      !child.stdin ||
      child.stdin.destroyed ||
      !child.stdin.writable ||
      child.stdin.writableEnded
    ) {
      this.onTransportError(new Error("EMCP_TRANSPORT_CLOSED: stdin unavailable"));
      return false;
    }
    const body = JSON.stringify(msg);
    const bytes = Buffer.byteLength(body, "utf8");
    try {
      child.stdin.write(`Content-Length: ${bytes}\r\n\r\n${body}`, (err) => {
        if (err) this.onTransportError(err);
      });
      return true;
    } catch (e) {
      this.onTransportError(e as Error);
      return false;
    }
  }
}

function normalizeTransportError(e: Error): Error {
  if (e.message.startsWith("EMCP_")) return e;
  return new Error(`EMCP_TRANSPORT_CLOSED: ${e.message}`);
}
