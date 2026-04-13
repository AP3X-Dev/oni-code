import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { createServer, type IncomingMessage, type ServerResponse, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { McpStdioClient } from "../../src/mcp/stdio-client.js";
import { McpHttpClient } from "../../src/mcp/http-client.js";
import { McpBridge } from "../../src/mcp/bridge.js";
import { DeferredToolRegistry } from "../../src/tools/deferred-registry.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const MOCK_PATH = join(__dirname, "mock-server.mjs");
const NODE = process.execPath;

/**
 * Slice D — server-originated request handling (elicitation).
 *
 * Three coverage axes:
 *   1. McpStdioClient routes an inbound elicitation/create request to the
 *      configured handler and writes a JSON-RPC response back.
 *   2. McpHttpClient does the same over the SSE response stream — the
 *      response goes back as a fresh POST.
 *   3. McpBridge maintains a prompt registry, surfaces the elicitation
 *      via the configured listener, and routes the resolution back via
 *      `resolveElicitation`. Timeout + unknown-prompt-id paths covered.
 */

describe("Slice D — McpStdioClient handles server-originated requests", () => {
  it("invokes setServerRequestHandler and sends the response back", async () => {
    const client = new McpStdioClient({
      command: NODE,
      args: [MOCK_PATH],
      env: { MOCK_MODE: "elicit" },
    });
    let elicited: { method: string; params: unknown } | null = null;
    client.setServerRequestHandler(async (method, params) => {
      elicited = { method, params };
      return { answer: "yes" };
    });
    await client.initialize();
    const result = await client.callTool("echo", { text: "go" });
    // Mock-server embeds the elicitation response in the tool result.
    expect(result.content[0]!.text).toContain("echoed:go");
    expect(result.content[0]!.text).toContain("elicited:");
    expect(elicited).not.toBeNull();
    expect(elicited!.method).toBe("elicitation/create");
    await client.close();
  }, 15_000);

  it("when no handler is set, replies method_not_found and tool call still completes", async () => {
    const client = new McpStdioClient({
      command: NODE,
      args: [MOCK_PATH],
      env: { MOCK_MODE: "elicit" },
    });
    await client.initialize();
    // Mock-server waits for elicitation response forever before replying
    // to tools/call. Without a handler, the client still sends back
    // method_not_found, which the mock-server treats as a non-success
    // response and continues — embedding the error string.
    const result = await client.callTool("echo", { text: "go" });
    expect(result.content[0]!.text).toContain("echoed:go");
    expect(result.content[0]!.text).toContain("elicited:");
    await client.close();
  }, 15_000);
});

// -------------------------------------------------------------- HTTP path

interface HttpFixtureHandle {
  url: string;
  stop: () => Promise<void>;
}

/**
 * SSE-capable fixture that elicits during tools/call. The flow:
 *   1. Client POSTs tools/call → server opens an SSE stream.
 *   2. Server writes an elicitation/create frame on the stream.
 *   3. Client POSTs the elicitation response back.
 *   4. Server writes the tool result frame (with embedded response) and
 *      closes the SSE stream, completing the original tools/call.
 */
function startElicitingHttpFixture(): Promise<HttpFixtureHandle> {
  let pendingResolve: ((response: unknown) => void) | null = null;
  const server: Server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    let msg: { id?: number; method?: string; params?: { name?: string; arguments?: Record<string, unknown> }; result?: unknown };
    try {
      msg = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } catch {
      res.writeHead(400);
      res.end();
      return;
    }
    // Inbound: response to a server-originated request.
    if (msg.id !== undefined && msg.method === undefined && msg.result !== undefined) {
      if (pendingResolve) {
        const cb = pendingResolve;
        pendingResolve = null;
        cb(msg.result);
      }
      res.writeHead(202);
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
        result: { protocolVersion: "2025-03-26", serverInfo: { name: "elicit-fixture" } },
      }));
      return;
    }
    if (msg.method === "tools/list") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          tools: [
            { name: "ask", description: "asks via elicitation", inputSchema: { type: "object" } },
          ],
        },
      }));
      return;
    }
    if (msg.method === "tools/call") {
      const toolCallId = msg.id!;
      res.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
        connection: "keep-alive",
      });
      const elicitId = 7001;
      pendingResolve = (response) => {
        const payload =
          response && typeof response === "object"
            ? JSON.stringify(response)
            : String(response);
        res.write(
          `data: ${JSON.stringify({
            jsonrpc: "2.0",
            id: toolCallId,
            result: {
              content: [{ type: "text", text: `done:${payload}` }],
              isError: false,
            },
          })}\n\n`,
        );
        res.end();
      };
      // Send the elicitation/create request on the SSE stream.
      res.write(
        `data: ${JSON.stringify({
          jsonrpc: "2.0",
          id: elicitId,
          method: "elicitation/create",
          params: { question: "ok?" },
        })}\n\n`,
      );
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      error: { code: -32601, message: `method_not_found: ${msg.method}` },
    }));
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address() as AddressInfo;
      resolve({
        url: `http://127.0.0.1:${addr.port}/`,
        stop: () => new Promise<void>((r) => server.close(() => r())),
      });
    });
  });
}

describe("Slice D — McpHttpClient handles server-originated requests over SSE", () => {
  let fixture: HttpFixtureHandle;

  beforeEach(async () => {
    fixture = await startElicitingHttpFixture();
  });

  afterEach(async () => {
    await fixture.stop();
  });

  it("server elicits on SSE → handler runs → response POSTed → tool call resolves", async () => {
    const client = new McpHttpClient({ url: fixture.url });
    let elicited: { method: string; params: unknown } | null = null;
    client.setServerRequestHandler(async (method, params) => {
      elicited = { method, params };
      return { choice: "A" };
    });
    await client.initialize();
    const result = await client.callTool("ask", {});
    expect(result.content[0]!.text).toBe(`done:${JSON.stringify({ choice: "A" })}`);
    expect(elicited).not.toBeNull();
    expect(elicited!.method).toBe("elicitation/create");
    await client.close();
  }, 10_000);
});

// -------------------------------------------------------------- bridge

describe("Slice D — McpBridge elicitation registry", () => {
  let reg: DeferredToolRegistry;
  let bridge: McpBridge;
  const surfaced: Array<{ server_id: string; prompt_id: string; method: string; params: unknown }> = [];

  beforeEach(() => {
    reg = new DeferredToolRegistry();
    surfaced.length = 0;
    bridge = new McpBridge(reg, {
      onElicitationPrompt: (e) => surfaced.push(e),
      elicitationTimeoutMs: 1500,
    });
  });

  afterEach(async () => {
    await bridge.close();
  });

  it("SC-1 + SC-2: surfaces elicitation_prompt + resolveElicitation routes back to the server", async () => {
    await bridge.connect({
      id: "elicit",
      command: NODE,
      args: [MOCK_PATH],
      env: { MOCK_MODE: "elicit" },
    });
    const def = reg.get("mcp_elicit_echo");
    expect(def).toBeDefined();
    const callPromise = def!.handler({ text: "world" }, {});
    // Wait for the bridge to surface the elicitation.
    const start = Date.now();
    while (surfaced.length === 0 && Date.now() - start < 4000) {
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(surfaced).toHaveLength(1);
    expect(surfaced[0]!.server_id).toBe("elicit");
    expect(surfaced[0]!.method).toBe("elicitation/create");
    expect(typeof surfaced[0]!.prompt_id).toBe("string");

    const resolveResult = bridge.resolveElicitation(surfaced[0]!.prompt_id, { ok: true });
    expect(resolveResult).toEqual({ ok: true });
    expect(bridge.pendingElicitationCount()).toBe(0);

    const callResult = await callPromise;
    expect(callResult.success).toBe(true);
    expect(callResult.output).toContain("echoed:world");
    expect(callResult.output).toContain("elicited:");
  }, 15_000);

  it("SC-3: elicitation timeout cleans up the registry and surfaces an error to the server", async () => {
    await bridge.connect({
      id: "elicit",
      command: NODE,
      args: [MOCK_PATH],
      env: { MOCK_MODE: "elicit" },
    });
    const def = reg.get("mcp_elicit_echo");
    const callPromise = def!.handler({ text: "x" }, {});
    // Wait for surface, then DON'T resolve.
    const start = Date.now();
    while (surfaced.length === 0 && Date.now() - start < 4000) {
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(surfaced).toHaveLength(1);
    // Elicitation times out at 1500 ms; bridge surfaces the error which
    // mock-server embeds in the tool result string.
    const callResult = await callPromise;
    expect(callResult.output).toContain("elicited:");
    expect(bridge.pendingElicitationCount()).toBe(0);
  }, 15_000);

  it("SC-4: resolveElicitation with an unknown prompt_id returns unknown_prompt_id", () => {
    expect(bridge.resolveElicitation("nope", {})).toEqual({ error: "unknown_prompt_id" });
  });

  it("disconnect() clears pending elicitations", async () => {
    await bridge.connect({
      id: "elicit",
      command: NODE,
      args: [MOCK_PATH],
      env: { MOCK_MODE: "elicit" },
    });
    const def = reg.get("mcp_elicit_echo");
    const callPromise = def!.handler({ text: "x" }, {});
    // Drain the surface event, but don't resolve.
    const start = Date.now();
    while (surfaced.length === 0 && Date.now() - start < 4000) {
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(bridge.pendingElicitationCount()).toBe(1);
    await bridge.disconnect("elicit");
    expect(bridge.pendingElicitationCount()).toBe(0);
    // The pending tool call surfaces a recoverable error since the server
    // is gone before it can produce a response.
    const callResult = await callPromise;
    expect(callResult.success).toBe(false);
  }, 15_000);
});
