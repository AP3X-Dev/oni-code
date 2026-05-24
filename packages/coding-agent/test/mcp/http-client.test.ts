import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createServer, type IncomingMessage, type ServerResponse, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { McpHttpClient } from "../../src/mcp/http-client.js";

/**
 * Fixture MCP-over-HTTP server. Speaks JSON-RPC 2.0 with
 * application/json responses (Slice C.2 surface — the streaming
 * text/event-stream path lands in C.3). Test passes a route table
 * mapping `method` → handler returning the JSON-RPC `result`/`error`.
 */
type RouteHandler = (params: unknown) => unknown | Promise<unknown>;

interface FixtureServerHandle {
  url: string;
  stop: () => Promise<void>;
  /** Last incoming request headers — for header-propagation assertions. */
  lastHeaders: () => Record<string, string | string[] | undefined>;
  /** Number of POST requests served. */
  requestCount: () => number;
}

interface FixtureOpts {
  /** When set, the server returns it as Mcp-Session-Id on the initialize response. */
  sessionId?: string;
}

function startFixture(
  routes: Record<string, RouteHandler>,
  fixtureOpts: FixtureOpts = {},
): Promise<FixtureServerHandle> {
  let lastHeaders: Record<string, string | string[] | undefined> = {};
  let count = 0;
  const server: Server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    if (req.method !== "POST") {
      res.writeHead(405);
      res.end();
      return;
    }
    lastHeaders = req.headers;
    count += 1;
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    let msg: { id?: number; method?: string; params?: unknown };
    try {
      msg = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } catch {
      res.writeHead(400);
      res.end();
      return;
    }
    // Notifications (no id) — 202 Accepted per MCP Streamable HTTP §.
    if (msg.id === undefined) {
      res.writeHead(202);
      res.end();
      return;
    }
    const handler = msg.method ? routes[msg.method] : undefined;
    if (!handler) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        jsonrpc: "2.0",
        id: msg.id,
        error: { code: -32601, message: `method_not_found: ${msg.method}` },
      }));
      return;
    }
    const out = await handler(msg.params);
    const body =
      out && typeof out === "object" && "error" in (out as Record<string, unknown>)
        ? { jsonrpc: "2.0", id: msg.id, error: (out as { error: unknown }).error }
        : { jsonrpc: "2.0", id: msg.id, result: out };
    const respHeaders: Record<string, string> = { "content-type": "application/json" };
    if (fixtureOpts.sessionId && msg.method === "initialize") {
      respHeaders["mcp-session-id"] = fixtureOpts.sessionId;
    }
    res.writeHead(200, respHeaders);
    res.end(JSON.stringify(body));
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address() as AddressInfo;
      resolve({
        url: `http://127.0.0.1:${addr.port}/`,
        stop: () => new Promise<void>((r) => server.close(() => r())),
        lastHeaders: () => lastHeaders,
        requestCount: () => count,
      });
    });
  });
}

/**
 * SSE fixture — every request is answered with a `text/event-stream`
 * body. Each route handler returns a list of frames to write as
 * `data: <json>\n\n`. Frames may include intermediate notifications
 * (no id) and the eventual response (id matching the request).
 */
type SseFrame = { id?: number; method?: string; result?: unknown; params?: unknown };
type SseRouteHandler = (id: number) => SseFrame[];

function startSseFixture(
  sseRoutes: Record<string, SseRouteHandler>,
): Promise<FixtureServerHandle> {
  // initialize/notifications/initialized still go via JSON for simplicity;
  // only the methods listed in `sseRoutes` switch the response shape.
  let lastHeaders: Record<string, string | string[] | undefined> = {};
  let count = 0;
  const server: Server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    lastHeaders = req.headers;
    count += 1;
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    let msg: { id?: number; method?: string; params?: unknown };
    try {
      msg = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } catch {
      res.writeHead(400);
      res.end();
      return;
    }
    if (msg.id === undefined) {
      res.writeHead(202);
      res.end();
      return;
    }
    if (msg.method === "initialize") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        jsonrpc: "2.0",
        id: msg.id,
        result: { protocolVersion: "2025-03-26", serverInfo: { name: "sse-fixture" } },
      }));
      return;
    }
    const handler = msg.method ? sseRoutes[msg.method] : undefined;
    if (!handler) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        jsonrpc: "2.0",
        id: msg.id,
        error: { code: -32601, message: `method_not_found: ${msg.method}` },
      }));
      return;
    }
    res.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-cache",
      connection: "keep-alive",
    });
    for (const frame of handler(msg.id!)) {
      const env: Record<string, unknown> = { jsonrpc: "2.0" };
      if (frame.id !== undefined) env.id = frame.id;
      if (frame.method !== undefined) env.method = frame.method;
      if (frame.params !== undefined) env.params = frame.params;
      if (frame.result !== undefined) env.result = frame.result;
      res.write(`data: ${JSON.stringify(env)}\n\n`);
    }
    res.end();
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address() as AddressInfo;
      resolve({
        url: `http://127.0.0.1:${addr.port}/`,
        stop: () => new Promise<void>((r) => server.close(() => r())),
        lastHeaders: () => lastHeaders,
        requestCount: () => count,
      });
    });
  });
}

const baseRoutes = (): Record<string, RouteHandler> => ({
  initialize: () => ({
    protocolVersion: "2025-03-26",
    serverInfo: { name: "fixture", version: "0.0.1" },
  }),
  "tools/list": () => ({
    tools: [
      {
        name: "echo",
        description: "echoes input",
        inputSchema: { type: "object", properties: { text: { type: "string" } } },
      },
    ],
  }),
  "tools/call": (params) => {
    const p = params as { name: string; arguments: { text?: string } };
    if (p.name === "boom") {
      return { content: [{ type: "text", text: "blew up" }], isError: true };
    }
    return { content: [{ type: "text", text: `echo:${p.arguments.text ?? ""}` }], isError: false };
  },
  "resources/list": () => ({
    resources: [{ uri: "file://x", name: "x", mimeType: "text/plain" }],
  }),
  "resources/read": (params) => {
    const p = params as { uri: string };
    return { contents: [{ uri: p.uri, mimeType: "text/plain", text: "hello" }] };
  },
  "prompts/list": () => ({
    prompts: [{ name: "greet", description: "say hi" }],
  }),
  "prompts/get": (params) => {
    const p = params as { name: string };
    return {
      description: `prompt:${p.name}`,
      messages: [{ role: "user", content: { type: "text", text: "hi" } }],
    };
  },
});

describe("McpHttpClient — Streamable HTTP, immediate JSON (C.2)", () => {
  let fixture: FixtureServerHandle;

  beforeEach(async () => {
    fixture = await startFixture(baseRoutes());
  });

  afterEach(async () => {
    await fixture.stop();
  });

  it("initialize round-trips and returns serverInfo", async () => {
    const client = new McpHttpClient({ url: fixture.url });
    const result = await client.initialize();
    expect(result.protocolVersion).toBe("2025-03-26");
    expect(result.serverInfo.name).toBe("fixture");
    expect(client.initialized).toBe(true);
    await client.close();
  });

  it("listTools returns tool definitions after initialize", async () => {
    const client = new McpHttpClient({ url: fixture.url });
    await client.initialize();
    const tools = await client.listTools();
    expect(tools).toHaveLength(1);
    expect(tools[0]!.name).toBe("echo");
    await client.close();
  });

  it("callTool returns content + isError correctly", async () => {
    const client = new McpHttpClient({ url: fixture.url });
    await client.initialize();
    const ok = await client.callTool("echo", { text: "abc" });
    expect(ok.isError).toBe(false);
    expect(ok.content[0]!.text).toBe("echo:abc");
    const err = await client.callTool("boom", {});
    expect(err.isError).toBe(true);
    expect(err.content[0]!.text).toBe("blew up");
    await client.close();
  });

  it("listResources / readResource work end-to-end", async () => {
    const client = new McpHttpClient({ url: fixture.url });
    await client.initialize();
    const resources = await client.listResources();
    expect(resources[0]!.uri).toBe("file://x");
    const read = await client.readResource("file://x");
    expect(read.contents[0]!.text).toBe("hello");
    await client.close();
  });

  it("listPrompts / getPrompt work end-to-end", async () => {
    const client = new McpHttpClient({ url: fixture.url });
    await client.initialize();
    const prompts = await client.listPrompts();
    expect(prompts[0]!.name).toBe("greet");
    const got = await client.getPrompt("greet");
    expect(got.description).toBe("prompt:greet");
    expect(got.messages[0]!.content.text).toBe("hi");
    await client.close();
  });

  it("propagates static request headers (e.g. Authorization)", async () => {
    const client = new McpHttpClient({
      url: fixture.url,
      headers: { authorization: "Bearer s3cret" },
    });
    await client.initialize();
    expect(fixture.lastHeaders()["authorization"]).toBe("Bearer s3cret");
    await client.close();
  });

  it("surfaces JSON-RPC error envelopes as EMCP_RPC_ERROR", async () => {
    await fixture.stop();
    fixture = await startFixture({
      ...baseRoutes(),
      "tools/list": () => ({ error: { code: -32602, message: "no tools today" } }),
    });
    const client = new McpHttpClient({ url: fixture.url });
    await client.initialize();
    await expect(client.listTools()).rejects.toThrow(/EMCP_RPC_ERROR.*no tools today/);
    await client.close();
  });

  it("after close(), further calls reject EMCP_TRANSPORT_CLOSED", async () => {
    const client = new McpHttpClient({ url: fixture.url });
    await client.initialize();
    await client.close();
    await expect(client.listTools()).rejects.toThrow(/EMCP_TRANSPORT_CLOSED/);
  });

  it("C.3 — handles text/event-stream response with single data frame", async () => {
    await fixture.stop();
    fixture = await startSseFixture({
      "tools/list": (id) => [
        { id, result: { tools: [{ name: "streamy", description: "via sse", inputSchema: {} }] } },
      ],
    });
    const client = new McpHttpClient({ url: fixture.url });
    await client.initialize();
    const tools = await client.listTools();
    expect(tools[0]!.name).toBe("streamy");
    await client.close();
  });

  it("C.3 — SSE: ignores intermediate notifications and resolves on matching id", async () => {
    await fixture.stop();
    fixture = await startSseFixture({
      "tools/call": (id) => [
        { method: "notifications/progress", params: { stage: "starting" } },
        { method: "notifications/progress", params: { stage: "halfway" } },
        { id, result: { content: [{ type: "text", text: "done!" }], isError: false } },
      ],
    });
    const client = new McpHttpClient({ url: fixture.url });
    await client.initialize();
    const out = await client.callTool("streamy", { x: 1 });
    expect(out.content[0]!.text).toBe("done!");
    await client.close();
  });

  it("C.3 — Mcp-Session-Id round-trip: persists from initialize, echoes on subsequent calls", async () => {
    await fixture.stop();
    fixture = await startFixture(baseRoutes(), { sessionId: "ses-abc-123" });
    const client = new McpHttpClient({ url: fixture.url });
    await client.initialize();
    // After initialize, the server's last header capture must include the
    // session id (sent on the notifications/initialized POST).
    expect(fixture.lastHeaders()["mcp-session-id"]).toBe("ses-abc-123");
    await client.listTools();
    expect(fixture.lastHeaders()["mcp-session-id"]).toBe("ses-abc-123");
    await client.close();
  });

  it("times out slow servers with EMCP_TIMEOUT", async () => {
    await fixture.stop();
    fixture = await startFixture({
      ...baseRoutes(),
      "tools/list": () =>
        new Promise((resolve) => setTimeout(() => resolve({ tools: [] }), 5_000)) as never,
    });
    const client = new McpHttpClient({ url: fixture.url, requestTimeoutMs: 200 });
    await client.initialize();
    await expect(client.listTools()).rejects.toThrow(/EMCP_TIMEOUT/);
    await client.close();
  }, 8_000);

  it("fires onClose once and closes the transport after a network drop", async () => {
    const closed: string[] = [];
    const client = new McpHttpClient({
      url: fixture.url,
      onClose: (reason) => closed.push(reason),
      requestTimeoutMs: 1000,
    });
    await client.initialize();

    const deadUrl = fixture.url;
    await fixture.stop();
    fixture = await startFixture(baseRoutes());
    expect(deadUrl).not.toBe(fixture.url);

    await expect(client.listTools()).rejects.toThrow(/EMCP_TRANSPORT_ERROR/);
    expect(closed).toHaveLength(1);
    expect(closed[0]).toContain("EMCP_TRANSPORT_ERROR");
    await expect(client.listTools()).rejects.toThrow(/EMCP_TRANSPORT_CLOSED/);
    expect(closed).toHaveLength(1);
  });
});
