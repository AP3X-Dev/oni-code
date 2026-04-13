import { describe, expect, it } from "vitest";
import {
  BraveSearchProvider,
  parseDuckDuckGoHtml,
  selectProvider,
} from "../../src/web/search.js";
import { defaultSettings } from "../../src/defaults.js";

describe("S16 — search provider factory", () => {
  it('returns null when provider is "none"', () => {
    expect(selectProvider(defaultSettings().web)).toBeNull();
  });
  it("returns BraveSearchProvider for brave", () => {
    const s = defaultSettings().web;
    s.search.provider = "brave";
    s.search.brave_api_key = "x";
    const p = selectProvider(s);
    expect(p?.kind).toBe("brave");
  });
  it("returns DuckDuckGoHtmlProvider for duckduckgo_html", () => {
    const s = defaultSettings().web;
    s.search.provider = "duckduckgo_html";
    const p = selectProvider(s);
    expect(p?.kind).toBe("duckduckgo_html");
  });
});

describe("S16 — BraveSearchProvider (injected fetch)", () => {
  it("maps Brave JSON response to canonical results", async () => {
    const fakeFetch = async () =>
      new Response(
        JSON.stringify({
          web: {
            results: [
              {
                title: "Alpha",
                url: "https://a.example",
                description: "first",
                age: "2h ago",
              },
              { title: "Beta", url: "https://b.example", description: "second" },
            ],
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    const p = new BraveSearchProvider("key", "oni/test");
    const results = await p.search("foo", { limit: 5, fetchImpl: fakeFetch as typeof fetch });
    expect(results).toHaveLength(2);
    expect(results[0]!.rank).toBe(0);
    expect(results[0]!.title).toBe("Alpha");
    expect(results[0]!.published).toBe("2h ago");
    expect(results[1]!.published).toBeUndefined();
  });

  it("rejects when api key missing", async () => {
    const p = new BraveSearchProvider("", "oni/test");
    await expect(p.search("x", {})).rejects.toThrow(/brave_api_key/);
  });

  it("surfaces non-2xx as EWEB_HTTP", async () => {
    const fakeFetch = async () => new Response("", { status: 429 });
    const p = new BraveSearchProvider("k", "oni/test");
    await expect(
      p.search("x", { fetchImpl: fakeFetch as typeof fetch }),
    ).rejects.toMatchObject({ code: "EWEB_HTTP" });
  });
});

describe("S16 — parseDuckDuckGoHtml", () => {
  it("extracts title, href, snippet from SERP block", () => {
    const html = `
      <div class="result results_links">
        <a class="result__a" href="/l/?uddg=https%3A%2F%2Fdocs.example%2Fpage">Docs <b>page</b></a>
        <a class="result__snippet" href="x">An <b>example</b> snippet.</a>
      </div>
      <div class="clear"></div>
      <div class="result results_links">
        <a class="result__a" href="https://other.example">Other title</a>
        <a class="result__snippet" href="x">Second snippet</a>
      </div>
      <div class="clear"></div>
    `;
    const r = parseDuckDuckGoHtml(html);
    expect(r).toHaveLength(2);
    expect(r[0]!.title).toBe("Docs page");
    expect(r[0]!.url).toBe("https://docs.example/page");
    expect(r[0]!.snippet).toContain("example");
    expect(r[0]!.rank).toBe(0);
    expect(r[1]!.url).toBe("https://other.example");
    expect(r[1]!.rank).toBe(1);
  });

  it("returns empty list when no blocks match", () => {
    expect(parseDuckDuckGoHtml("<html><body>nope</body></html>")).toEqual([]);
  });
});
