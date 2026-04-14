/**
 * Opt-8 Item #7 — web RPC handler group (S16). Covers `web_fetch`
 * (URL → content with truncation) and `web_search` (query → ranked
 * results). Disabled by default at the Settings level; handlers
 * themselves fail with the standard `ERPC command "..." requires the
 * runtime to supply a graph-turn hook` error when web tools aren't
 * wired.
 */

import { requireGraphHook, type RpcContext } from "../rpc.js";

export async function webFetch(
  args: Record<string, unknown>,
  ctx: RpcContext,
): Promise<unknown> {
  requireGraphHook(ctx.onWebFetch, "web_fetch");
  const url = typeof args.url === "string" ? args.url : "";
  if (!url) throw new Error('"url" is required');
  const payload: { url: string; max_bytes?: number; timeout_ms?: number } = { url };
  if (typeof args.max_bytes === "number") payload.max_bytes = args.max_bytes;
  if (typeof args.timeout_ms === "number") payload.timeout_ms = args.timeout_ms;
  return ctx.onWebFetch!(payload);
}

export async function webSearch(
  args: Record<string, unknown>,
  ctx: RpcContext,
): Promise<unknown> {
  requireGraphHook(ctx.onWebSearch, "web_search");
  const query = typeof args.query === "string" ? args.query : "";
  if (!query) throw new Error('"query" is required');
  const payload: {
    query: string;
    limit?: number;
    country?: string;
    language?: string;
  } = { query };
  if (typeof args.limit === "number") payload.limit = args.limit;
  if (typeof args.country === "string") payload.country = args.country;
  if (typeof args.language === "string") payload.language = args.language;
  return ctx.onWebSearch!(payload);
}
