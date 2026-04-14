/**
 * Opt-8 Item #7 — monitor + tool-search RPC handler group. Covers
 * `tool_search` (S18 deferred-tool lookup) and `monitor_bash_task`
 * (S17 cursor-based tail on a background bash task, now routed through
 * the registry's event-driven `waitFor` — see Opt-8 Item #17).
 *
 * Both handlers clamp their numeric inputs before delegating, matching
 * the pre-extraction behaviour.
 */

import { requireGraphHook, type RpcContext } from "../rpc.js";

export async function toolSearch(
  args: Record<string, unknown>,
  ctx: RpcContext,
): Promise<unknown> {
  requireGraphHook(ctx.onToolSearch, "tool_search");
  const query = typeof args.query === "string" ? args.query : "";
  if (!query) throw new Error('"query" is required');
  const payload: { query: string; max_results?: number } = { query };
  if (typeof args.max_results === "number" && Number.isFinite(args.max_results)) {
    payload.max_results = Math.max(1, Math.min(25, Math.floor(args.max_results)));
  }
  return ctx.onToolSearch!(payload);
}

export async function monitorBashTask(
  args: Record<string, unknown>,
  ctx: RpcContext,
): Promise<unknown> {
  requireGraphHook(ctx.onMonitorBashTask, "monitor_bash_task");
  const task_id = typeof args.task_id === "string" ? args.task_id : "";
  if (!task_id) throw new Error('"task_id" is required');
  const payload: {
    task_id: string;
    cursor?: number;
    follow?: boolean;
    timeout_ms?: number;
    max_bytes?: number;
  } = { task_id };
  if (typeof args.cursor === "number" && Number.isFinite(args.cursor)) {
    payload.cursor = Math.max(0, Math.floor(args.cursor));
  }
  if (typeof args.follow === "boolean") payload.follow = args.follow;
  if (typeof args.timeout_ms === "number" && Number.isFinite(args.timeout_ms)) {
    payload.timeout_ms = Math.max(0, Math.min(30_000, Math.floor(args.timeout_ms)));
  }
  if (typeof args.max_bytes === "number" && Number.isFinite(args.max_bytes)) {
    payload.max_bytes = Math.max(1, Math.floor(args.max_bytes));
  }
  return ctx.onMonitorBashTask!(payload);
}
