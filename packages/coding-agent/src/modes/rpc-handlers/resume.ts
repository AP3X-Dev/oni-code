/**
 * Opt-8 Item #7 — resume + queue RPC handler group (S09). Covers
 * `resume` (strategy-driven recovery after an interrupted turn),
 * `list_interrupted_turns` (SessionStore scan), `list_queue` (reads
 * active steering / follow_up queues), `clear_queue` (delegates to
 * the runtime's queue teardown hook).
 */

import { requireGraphHook, type RpcContext } from "../rpc.js";
import type { InterruptedTurnReport, ResumeStrategy } from "../../types.js";

export async function resume(
  args: Record<string, unknown>,
  ctx: RpcContext,
): Promise<unknown> {
  requireGraphHook(ctx.onResume, "resume");
  const strategy = args.strategy;
  if (strategy !== "retry_tool" && strategy !== "abandon_tool" && strategy !== "inspect") {
    throw new Error(`invalid resume strategy: ${String(strategy)}`);
  }
  const payload: { thread_id?: string; strategy: ResumeStrategy } = { strategy };
  if (typeof args.thread_id === "string") payload.thread_id = args.thread_id;
  return ctx.onResume!(payload);
}

export async function listInterruptedTurns(
  _args: Record<string, unknown>,
  ctx: RpcContext,
): Promise<unknown> {
  const reports: InterruptedTurnReport[] = ctx.sessionStore.detectInterruptedTurns({});
  return { reports };
}

export async function listQueue(
  args: Record<string, unknown>,
  ctx: RpcContext,
): Promise<unknown> {
  const threadId = typeof args.thread_id === "string" ? args.thread_id : ctx.currentSessionId;
  if (!threadId) return { steering: [], follow_up: [] };
  const which = args.queue === "steering" || args.queue === "follow_up" || args.queue === "both"
    ? args.queue
    : "both";
  const out: { steering?: unknown; follow_up?: unknown } = {};
  if (which === "steering" || which === "both") {
    out.steering = ctx.sessionStore.getActiveQueue(threadId, "steering");
  }
  if (which === "follow_up" || which === "both") {
    out.follow_up = ctx.sessionStore.getActiveQueue(threadId, "follow_up");
  }
  return out;
}

export async function clearQueue(
  args: Record<string, unknown>,
  ctx: RpcContext,
): Promise<unknown> {
  requireGraphHook(ctx.onClearQueue, "clear_queue");
  const queue = args.queue;
  if (queue !== "steering" && queue !== "follow_up") {
    throw new Error('"queue" must be "steering" or "follow_up"');
  }
  return ctx.onClearQueue!({ queue });
}
