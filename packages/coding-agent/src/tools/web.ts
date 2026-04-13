/**
 * S16 — WebFetch + WebSearch tool factories. Both tools are `read_side: true`;
 * they gate on `settings.web.enabled` and (for search) on the configured
 * provider. Operational errors surface as `success: false` CoreToolResult
 * entries with a stable error string so the loop can retry cleanly.
 */

import type { WebSettings } from "../types.js";
import { WebError, fetchUrl, type FetchOptions } from "../web/fetcher.js";
import {
  selectProvider,
  type WebSearchProvider,
  type WebSearchOptions,
} from "../web/search.js";
import type { CoreToolResult } from "./read.js";

export type WebToolDeps = {
  settings: () => WebSettings;
  /** Test seam — overrides provider selection entirely. */
  providerOverride?: () => WebSearchProvider | null;
  /** Test seam — overrides `globalThis.fetch` for `WebFetch`. */
  fetchImpl?: typeof fetch;
  /** Optional lifecycle emitter. */
  emit?: (event: { type: string } & Record<string, unknown>) => void;
};

function err(tool: string, e: unknown): CoreToolResult {
  const code = (e as WebError).code ?? "EWEB_NETWORK";
  const msg = (e as Error).message ?? String(e);
  return {
    tool_name: tool,
    success: false,
    output: `${code}: ${msg}`,
    error: `${code}: ${msg}`,
    class: "recoverable",
  };
}

function disabled(tool: string): CoreToolResult {
  return err(
    tool,
    new WebError(
      "EWEB_BLOCKED",
      "settings.web.enabled is false (opt-in required)",
    ),
  );
}

// ---------------------------------------------------------------------------
// WebFetch
// ---------------------------------------------------------------------------

export const WEB_FETCH_PARAMETERS = {
  type: "object" as const,
  properties: {
    url: { type: "string" },
    max_bytes: { type: "integer", minimum: 256 },
    timeout_ms: { type: "integer", minimum: 500 },
  },
  required: ["url"],
  additionalProperties: false,
};

export function makeWebFetchTool(deps: WebToolDeps) {
  return async (args: Record<string, unknown>): Promise<CoreToolResult> => {
    const settings = deps.settings();
    if (!settings.enabled) return disabled("WebFetch");
    const url = typeof args.url === "string" ? args.url : "";
    const opts: FetchOptions = {};
    if (typeof args.max_bytes === "number") opts.max_bytes = args.max_bytes;
    if (typeof args.timeout_ms === "number") opts.timeout_ms = args.timeout_ms;
    if (deps.fetchImpl) opts.fetchImpl = deps.fetchImpl;
    deps.emit?.({ type: "web_fetch_started", url });
    try {
      const result = await fetchUrl(url, settings, opts);
      deps.emit?.({
        type: "web_fetch_completed",
        url,
        status: result.status,
        bytes: result.bytes_read,
        truncated: result.truncated,
      });
      return {
        tool_name: "WebFetch",
        success: true,
        output: JSON.stringify(result),
        class: "ok",
      };
    } catch (e) {
      deps.emit?.({
        type: "web_fetch_failed",
        url,
        code: (e as WebError).code ?? "EWEB_NETWORK",
      });
      return err("WebFetch", e);
    }
  };
}

// ---------------------------------------------------------------------------
// WebSearch
// ---------------------------------------------------------------------------

export const WEB_SEARCH_PARAMETERS = {
  type: "object" as const,
  properties: {
    query: { type: "string" },
    limit: { type: "integer", minimum: 1, maximum: 50 },
    country: { type: "string" },
    language: { type: "string" },
  },
  required: ["query"],
  additionalProperties: false,
};

export function makeWebSearchTool(deps: WebToolDeps) {
  return async (args: Record<string, unknown>): Promise<CoreToolResult> => {
    const settings = deps.settings();
    if (!settings.enabled) return disabled("WebSearch");
    const query = typeof args.query === "string" ? args.query : "";
    if (!query) return err("WebSearch", new WebError("EWEB_INVALID_ARG", '"query" is required'));
    const provider = deps.providerOverride
      ? deps.providerOverride()
      : selectProvider(settings);
    if (!provider) {
      return err(
        "WebSearch",
        new WebError(
          "EWEB_BLOCKED",
          "ESEARCH_NO_PROVIDER: settings.web.search.provider is 'none' (configure a provider to enable WebSearch)",
        ),
      );
    }
    const opts: WebSearchOptions = {};
    const defaultLimit = settings.search.default_limit;
    const hardLimit = settings.search.hard_limit;
    if (typeof args.limit === "number") {
      opts.limit = Math.min(args.limit, hardLimit);
    } else {
      opts.limit = defaultLimit;
    }
    if (typeof args.country === "string") opts.country = args.country;
    if (typeof args.language === "string") opts.language = args.language;
    if (deps.fetchImpl) opts.fetchImpl = deps.fetchImpl;
    deps.emit?.({ type: "web_search_started", provider: provider.kind, query });
    try {
      const results = await provider.search(query, opts);
      deps.emit?.({
        type: "web_search_completed",
        provider: provider.kind,
        query,
        count: results.length,
      });
      return {
        tool_name: "WebSearch",
        success: true,
        output: JSON.stringify({ provider: provider.kind, results }),
        class: "ok",
      };
    } catch (e) {
      deps.emit?.({
        type: "web_search_failed",
        provider: provider.kind,
        query,
        code: (e as WebError).code ?? "EWEB_NETWORK",
      });
      return err("WebSearch", e);
    }
  };
}
