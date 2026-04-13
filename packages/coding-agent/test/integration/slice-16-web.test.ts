import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createServer, type Server } from "node:http";
import { defaultSettings } from "../../src/defaults.js";
import {
  makeWebFetchTool,
  makeWebSearchTool,
} from "../../src/tools/web.js";
import { createRpcHandlers, type RpcContext } from "../../src/modes/rpc.js";
import type { WebSearchProvider, WebSearchResult } from "../../src/web/search.js";
import type { WebSettings } from "../../src/types.js";

/**
 * S16 GATE — end-to-end: local HTTP server + WebFetch tool + scripted
 * WebSearch provider + RPC dispatch through ctx hooks.
 */

function enabled(): WebSettings {
  return {
    ...defaultSettings().web,
    enabled: true,
    default_fetch_timeout_ms: 1_500,
    hard_fetch_timeout_ms: 3_000,
    default_max_bytes: 8_192,
  };
}

describe("S16 GATE — web tools E2E", () => {
  let srv: Server | null = null;
  let baseUrl = "";
  beforeEach(async () => {
    srv = createServer((req, res) => {
      if (req.url === "/json") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, count: 3 }));
        return;
      }
      if (req.url === "/html") {
        res.writeHead(200, { "content-type": "text/html" });
        res.end(
          `<html><body><h1>Oni Docs</h1><p>Welcome to <a href="https://oni.example/guide">the guide</a>.</p></body></html>`,
        );
        return;
      }
      if (req.url === "/large") {
        res.writeHead(200, { "content-type": "text/plain" });
        res.end("x".repeat(50_000));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((r) => srv!.listen(0, "127.0.0.1", r));
    const addr = srv!.address();
    if (typeof addr === "string" || !addr) throw new Error("no address");
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterEach(async () => {
    if (srv) await new Promise<void>((r) => srv!.close(() => r()));
    srv = null;
  });

  it("WebFetch JSON endpoint round-trip", async () => {
    const tool = makeWebFetchTool({ settings: () => enabled() });
    const out = await tool({ url: `${baseUrl}/json` });
    expect(out.success).toBe(true);
    const body = JSON.parse(out.output);
    expect(body.content).toContain('"ok": true');
    expect(body.truncated).toBe(false);
  });

  it("WebFetch HTML → markdown preserves link", async () => {
    const tool = makeWebFetchTool({ settings: () => enabled() });
    const out = await tool({ url: `${baseUrl}/html` });
    expect(out.success).toBe(true);
    const body = JSON.parse(out.output);
    expect(body.content).toContain("# Oni Docs");
    expect(body.content).toContain("[the guide](https://oni.example/guide)");
  });

  it("WebFetch enforces max_bytes on large bodies", async () => {
    const tool = makeWebFetchTool({ settings: () => enabled() });
    const out = await tool({ url: `${baseUrl}/large`, max_bytes: 512 });
    const body = JSON.parse(out.output);
    expect(body.truncated).toBe(true);
    expect(body.content).toMatch(/truncated at 512 bytes/);
  });

  it("WebSearch via scripted provider round-trips through RPC ctx hook", async () => {
    const injected: WebSearchProvider = {
      kind: "brave",
      async search(query) {
        const r: WebSearchResult[] = [
          { title: "first", url: "https://a", snippet: `q=${query}`, rank: 0 },
          { title: "second", url: "https://b", snippet: "", rank: 1 },
        ];
        return r;
      },
    };
    const tool = makeWebSearchTool({
      settings: () => enabled(),
      providerOverride: () => injected,
    });
    const handlers = createRpcHandlers();
    const ctx: RpcContext = {
      sessionStore: {} as unknown as RpcContext["sessionStore"],
      emitEvent: () => {},
      onWebSearch: async (args) => {
        const toolResult = await tool(args as Record<string, unknown>);
        return JSON.parse(toolResult.output);
      },
    } as RpcContext;
    const resp = (await handlers.web_search!(
      { query: "oni docs", limit: 2 },
      ctx,
    )) as { provider: string; results: WebSearchResult[] };
    expect(resp.provider).toBe("brave");
    expect(resp.results).toHaveLength(2);
    expect(resp.results[0]!.snippet).toBe("q=oni docs");
  });
});
