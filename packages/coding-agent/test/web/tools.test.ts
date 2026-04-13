import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createServer, type Server } from "node:http";
import { defaultSettings } from "../../src/defaults.js";
import {
  makeWebFetchTool,
  makeWebSearchTool,
} from "../../src/tools/web.js";
import type { WebSearchProvider, WebSearchResult } from "../../src/web/search.js";
import type { WebSettings } from "../../src/types.js";

function enabled(): WebSettings {
  return {
    ...defaultSettings().web,
    enabled: true,
    default_fetch_timeout_ms: 1_000,
    hard_fetch_timeout_ms: 2_000,
    default_max_bytes: 4_096,
  };
}

describe("S16 — WebFetch tool", () => {
  let srv: Server | null = null;
  let baseUrl = "";
  beforeEach(async () => {
    srv = createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("hello world");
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

  it("disabled when settings.web.enabled is false", async () => {
    const tool = makeWebFetchTool({
      settings: () => defaultSettings().web, // disabled by default
    });
    const out = await tool({ url: baseUrl });
    expect(out.success).toBe(false);
    expect(out.error).toContain("opt-in required");
  });

  it("happy path round-trip", async () => {
    const events: Array<{ type: string }> = [];
    const tool = makeWebFetchTool({
      settings: () => enabled(),
      emit: (e) => events.push(e),
    });
    const out = await tool({ url: baseUrl });
    expect(out.success).toBe(true);
    const body = JSON.parse(out.output);
    expect(body.content).toBe("hello world");
    expect(events.map((e) => e.type)).toEqual([
      "web_fetch_started",
      "web_fetch_completed",
    ]);
  });

  it("emits web_fetch_failed on EWEB_BLOCKED", async () => {
    const events: Array<{ type: string }> = [];
    const tool = makeWebFetchTool({
      settings: () => enabled(),
      emit: (e) => events.push(e),
    });
    const out = await tool({ url: "ftp://example.com" });
    expect(out.success).toBe(false);
    expect(events.some((e) => e.type === "web_fetch_failed")).toBe(true);
  });
});

describe("S16 — WebSearch tool", () => {
  function injectProvider(results: WebSearchResult[]): WebSearchProvider {
    return {
      kind: "brave",
      async search(query, opts) {
        return results.map((r, i) => ({ ...r, rank: i })).slice(0, opts.limit ?? 10);
      },
    };
  }

  it("disabled when settings.web.enabled is false", async () => {
    const tool = makeWebSearchTool({
      settings: () => defaultSettings().web,
    });
    const out = await tool({ query: "x" });
    expect(out.success).toBe(false);
  });

  it('returns ESEARCH_NO_PROVIDER when provider is "none"', async () => {
    const tool = makeWebSearchTool({ settings: () => enabled() });
    const out = await tool({ query: "x" });
    expect(out.success).toBe(false);
    expect(out.error).toContain("ESEARCH_NO_PROVIDER");
  });

  it("happy path via injected provider", async () => {
    const tool = makeWebSearchTool({
      settings: () => enabled(),
      providerOverride: () =>
        injectProvider([
          { title: "t1", url: "https://a", snippet: "s1", rank: 0 },
          { title: "t2", url: "https://b", snippet: "s2", rank: 0 },
        ]),
    });
    const out = await tool({ query: "anything", limit: 2 });
    expect(out.success).toBe(true);
    const body = JSON.parse(out.output);
    expect(body.provider).toBe("brave");
    expect(body.results).toHaveLength(2);
    expect(body.results[0].rank).toBe(0);
    expect(body.results[1].rank).toBe(1);
  });

  it("empty query rejected", async () => {
    const tool = makeWebSearchTool({
      settings: () => enabled(),
      providerOverride: () => injectProvider([]),
    });
    const out = await tool({ query: "" });
    expect(out.success).toBe(false);
    expect(out.error).toContain("EWEB_INVALID_ARG");
  });
});
