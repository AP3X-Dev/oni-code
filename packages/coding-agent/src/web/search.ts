/**
 * S16 — Web search provider abstraction + built-in adapters.
 *
 * Callers (the WebSearch tool) consume a `WebSearchProvider`. Production
 * builds pick the provider by `settings.web.search.provider`. Tests inject
 * a scripted provider for determinism.
 */

import type {
  WebSearchProviderKind,
  WebSearchResult,
  WebSettings,
} from "../types.js";
import { WebError } from "./fetcher.js";

export interface WebSearchOptions {
  limit?: number;
  country?: string;
  language?: string;
  /** Test seam — overrides `globalThis.fetch`. */
  fetchImpl?: typeof fetch;
}

export interface WebSearchProvider {
  readonly kind: WebSearchProviderKind;
  search(query: string, opts: WebSearchOptions): Promise<WebSearchResult[]>;
}

export class BraveSearchProvider implements WebSearchProvider {
  readonly kind = "brave" as const;
  constructor(private readonly apiKey: string, private readonly userAgent: string) {}
  async search(query: string, opts: WebSearchOptions): Promise<WebSearchResult[]> {
    if (!this.apiKey) {
      throw new WebError(
        "EWEB_INVALID_ARG",
        "BraveSearchProvider requires settings.web.search.brave_api_key",
      );
    }
    const limit = opts.limit ?? 10;
    const url = new URL("https://api.search.brave.com/res/v1/web/search");
    url.searchParams.set("q", query);
    url.searchParams.set("count", String(limit));
    if (opts.country) url.searchParams.set("country", opts.country);
    if (opts.language) url.searchParams.set("search_lang", opts.language);
    const fetchImpl = opts.fetchImpl ?? globalThis.fetch;
    const resp = await fetchImpl(url.toString(), {
      headers: {
        accept: "application/json",
        "user-agent": this.userAgent,
        "x-subscription-token": this.apiKey,
      },
    });
    if (!resp.ok) {
      throw new WebError("EWEB_HTTP", `brave search ${resp.status}`);
    }
    const body = (await resp.json()) as {
      web?: { results?: Array<{ title?: string; url?: string; description?: string; age?: string }> };
    };
    const results = body.web?.results ?? [];
    return results.slice(0, limit).map((r, i) => ({
      title: r.title ?? "",
      url: r.url ?? "",
      snippet: r.description ?? "",
      ...(r.age !== undefined ? { published: r.age } : {}),
      rank: i,
    }));
  }
}

export class DuckDuckGoHtmlProvider implements WebSearchProvider {
  readonly kind = "duckduckgo_html" as const;
  constructor(private readonly userAgent: string, private readonly region?: string) {}
  async search(query: string, opts: WebSearchOptions): Promise<WebSearchResult[]> {
    const limit = opts.limit ?? 10;
    const url = new URL("https://html.duckduckgo.com/html/");
    url.searchParams.set("q", query);
    if (this.region) url.searchParams.set("kl", this.region);
    const fetchImpl = opts.fetchImpl ?? globalThis.fetch;
    const resp = await fetchImpl(url.toString(), {
      headers: { "user-agent": this.userAgent, accept: "text/html" },
    });
    if (!resp.ok) throw new WebError("EWEB_HTTP", `ddg search ${resp.status}`);
    const html = await resp.text();
    return parseDuckDuckGoHtml(html).slice(0, limit);
  }
}

/** Public for test reuse. Parses DDG's `/html/` SERP into canonical results. */
export function parseDuckDuckGoHtml(html: string): WebSearchResult[] {
  const results: WebSearchResult[] = [];
  const blockRe = /<div class="result[^"]*"[^>]*>([\s\S]*?)<\/div>\s*<div class="clear"/g;
  let rank = 0;
  let m: RegExpExecArray | null;
  while ((m = blockRe.exec(html)) !== null) {
    const block = m[1]!;
    const aMatch = /<a\s+[^>]*class="result__a"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/.exec(block);
    if (!aMatch) continue;
    const snippetMatch = /<a[^>]*class="result__snippet"[^>]*>([\s\S]*?)<\/a>/.exec(block);
    const title = stripTags(aMatch[2]!).trim();
    let url = aMatch[1]!;
    // DDG wraps external links in /l/?uddg=<encoded>
    const uddg = /[?&]uddg=([^&]+)/.exec(url);
    if (uddg) {
      try {
        url = decodeURIComponent(uddg[1]!);
      } catch {
        /* */
      }
    }
    const snippet = snippetMatch ? stripTags(snippetMatch[1]!).trim() : "";
    results.push({ title, url, snippet, rank });
    rank++;
  }
  return results;
}

function stripTags(s: string): string {
  return s.replace(/<[^>]+>/g, "");
}

/** Factory — picks a provider from settings. Returns null if `provider: "none"`. */
export function selectProvider(settings: WebSettings): WebSearchProvider | null {
  switch (settings.search.provider) {
    case "brave":
      return new BraveSearchProvider(
        settings.search.brave_api_key ?? "",
        settings.user_agent,
      );
    case "duckduckgo_html":
      return new DuckDuckGoHtmlProvider(
        settings.user_agent,
        settings.search.duckduckgo_region,
      );
    case "none":
      return null;
  }
}
