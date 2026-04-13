import { describe, expect, it, beforeEach, afterEach } from "vitest";
import { createServer, type IncomingMessage, type ServerResponse, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { DeferredToolRegistry } from "../../src/tools/deferred-registry.js";
import { McpBridge } from "../../src/mcp/bridge.js";

/**
 * Slice C.2 integration — McpBridge over the Streamable HTTP transport.
 * Exercises end-to-end:
 *   - bridge.connect({ transport: "http", url, ... }) registers a
 *     deferred tool prefixed `mcp_<id>_<tool>`,
 *   - the registered handler routes back to the HTTP server,
 *   - tools/resources/prompts surfaces all flow through the same
 *     transport,
 *   - bridge.disconnect() releases deferred entries.
 */

interface FixtureHandle {
  url: string;
  stop: () => Promise<void>;
}

function startMcpHttpFixture(): Promise<FixtureHandle> {
  const server: Server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    if (req.method !== "POST") {
      res.writeHead(405);
      res.end();
      return;
    }
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    let msg: { id?: number; method?: string; params?: { name?: string; arguments?: { text?: string }; uri?: string } };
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
    let result: unknown = null;
    switch (msg.method) {
      case "initialize":
        result = {
          protocolVersion: "2025-03-26",
          serverInfo: { name: "fixture-http", version: "0.0.1" },
        };
        break;
      case "tools/list":
        result = {
          tools: [
            {
              name: "echo",
              description: "echoes input text",
              inputSchema: {
                type: "object",
                properties: { text: { type: "string" } },
                required: ["text"],
              },
            },
          ],
        };
        break;
      case "tools/call": {
        const text = msg.params?.arguments?.text ?? "";
        result = { content: [{ type: "text", text: `echoed:${text}` }], isError: false };
        break;
      }
      case "resources/list":
        result = {
          resources: [{ uri: "memo://note", name: "note", mimeType: "text/plain" }],
        };
        break;
      case "resources/read":
        result = {
          contents: [{ uri: msg.params?.uri ?? "", mimeType: "text/plain", text: "memo body" }],
        };
        break;
      case "prompts/list":
        result = { prompts: [{ name: "greet", description: "say hi" }] };
        break;
      case "prompts/get":
        result = {
          description: "greet",
          messages: [{ role: "user", content: { type: "text", text: "hello!" } }],
        };
        break;
      default:
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({
          jsonrpc: "2.0",
          id: msg.id,
          error: { code: -32601, message: `method_not_found: ${msg.method}` },
        }));
        return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }));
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

describe("Slice C.2 — McpBridge over Streamable HTTP", () => {
  let reg: DeferredToolRegistry;
  let bridge: McpBridge;
  let fixture: FixtureHandle;

  beforeEach(async () => {
    reg = new DeferredToolRegistry();
    bridge = new McpBridge(reg);
    fixture = await startMcpHttpFixture();
  });

  afterEach(async () => {
    await bridge.close();
    await fixture.stop();
  });

  it("SC-1 + SC-5: connect({transport:'http'}) discovers tools and registers as deferred", async () => {
    const res = await bridge.connect({
      id: "fixture",
      transport: "http",
      url: fixture.url,
    });
    expect(res.tools).toEqual(["mcp_fixture_echo"]);
    expect(reg.has("mcp_fixture_echo")).toBe(true);
    expect(bridge.listServers()).toEqual([{ id: "fixture", tool_count: 1 }]);
  });

  it("SC-2: registered handler routes back to the HTTP server (immediate JSON path)", async () => {
    await bridge.connect({
      id: "fixture",
      transport: "http",
      url: fixture.url,
    });
    const def = reg.get("mcp_fixture_echo");
    const result = await def!.handler({ text: "world" }, {});
    expect(result.success).toBe(true);
    expect(result.output).toBe("echoed:world");
  });

  it("resources + prompts surfaces work over HTTP transport", async () => {
    await bridge.connect({
      id: "fixture",
      transport: "http",
      url: fixture.url,
    });
    const resources = await bridge.listResources("fixture");
    expect(resources.map((r) => r.uri)).toEqual(["memo://note"]);
    const read = await bridge.readResource("fixture", "memo://note");
    expect(read.contents[0]!.text).toBe("memo body");
    const prompts = await bridge.listPrompts("fixture");
    expect(prompts.map((p) => p.name)).toEqual(["greet"]);
    const got = await bridge.getPrompt("fixture", "greet");
    expect(got.messages[0]!.content.text).toBe("hello!");
  });

  it("disconnect() drops deferred entries and frees the transport", async () => {
    await bridge.connect({
      id: "fixture",
      transport: "http",
      url: fixture.url,
    });
    expect(reg.has("mcp_fixture_echo")).toBe(true);
    await bridge.disconnect("fixture");
    expect(reg.has("mcp_fixture_echo")).toBe(false);
    expect(bridge.listServers()).toEqual([]);
  });
});
