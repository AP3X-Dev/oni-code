/**
 * Opt-8 Item #7 — subagent RPC handler group, extracted from
 * `modes/rpc.ts`. S12-minimal (spawn, abort) + S12-extended
 * (send_message, wait, list, prune, get, resume). Swarm /
 * coordinator / scratchpad commands stay in rpc.ts until their own
 * extraction session — they're logically a different subsystem.
 *
 * Handlers take `(args, ctx)` and delegate to runtime hooks on
 * `RpcContext`. No business logic; shape validation only.
 */

import { requireGraphHook, type RpcContext } from "../rpc.js";

export async function spawnSubagent(
  args: Record<string, unknown>,
  ctx: RpcContext,
): Promise<unknown> {
  requireGraphHook(ctx.onSpawnSubagent, "spawn_subagent");
  return ctx.onSpawnSubagent!(args);
}

export async function abortSubagent(
  args: Record<string, unknown>,
  ctx: RpcContext,
): Promise<unknown> {
  requireGraphHook(ctx.onAbortSubagent, "abort_subagent");
  const subagent_id = typeof args.subagent_id === "string" ? args.subagent_id : "";
  if (!subagent_id) throw new Error('"subagent_id" is required');
  const payload: { subagent_id: string; reason?: string } = { subagent_id };
  if (typeof args.reason === "string") payload.reason = args.reason;
  return ctx.onAbortSubagent!(payload);
}

export async function sendMessage(
  args: Record<string, unknown>,
  ctx: RpcContext,
): Promise<unknown> {
  requireGraphHook(ctx.onSendMessage, "send_message");
  const subagent_id = typeof args.subagent_id === "string" ? args.subagent_id : "";
  const message = typeof args.message === "string" ? args.message : "";
  if (!subagent_id) throw new Error('"subagent_id" is required');
  if (!message) throw new Error('"message" is required');
  const payload: {
    subagent_id: string;
    message: string;
    wait?: boolean;
    timeout_ms?: number;
  } = { subagent_id, message };
  if (typeof args.wait === "boolean") payload.wait = args.wait;
  if (typeof args.timeout_ms === "number") payload.timeout_ms = args.timeout_ms;
  return ctx.onSendMessage!(payload);
}

export async function waitSubagent(
  args: Record<string, unknown>,
  ctx: RpcContext,
): Promise<unknown> {
  requireGraphHook(ctx.onWaitSubagent, "wait_subagent");
  const subagent_id = typeof args.subagent_id === "string" ? args.subagent_id : "";
  if (!subagent_id) throw new Error('"subagent_id" is required');
  const payload: { subagent_id: string; timeout_ms?: number } = { subagent_id };
  if (typeof args.timeout_ms === "number") payload.timeout_ms = args.timeout_ms;
  return ctx.onWaitSubagent!(payload);
}

export async function listSubagents(
  args: Record<string, unknown>,
  ctx: RpcContext,
): Promise<unknown> {
  requireGraphHook(ctx.onListSubagents, "list_subagents");
  const scope = args.scope === "lineage" || args.scope === "direct" ? args.scope : undefined;
  const payload: { scope?: "direct" | "lineage" } = {};
  if (scope) payload.scope = scope;
  return ctx.onListSubagents!(payload);
}

export async function pruneSubagent(
  args: Record<string, unknown>,
  ctx: RpcContext,
): Promise<unknown> {
  requireGraphHook(ctx.onPruneSubagent, "prune_subagent");
  const subagent_id = typeof args.subagent_id === "string" ? args.subagent_id : "";
  if (!subagent_id) throw new Error('"subagent_id" is required');
  const payload: { subagent_id: string; remove_worktree?: boolean } = { subagent_id };
  if (typeof args.remove_worktree === "boolean") payload.remove_worktree = args.remove_worktree;
  return ctx.onPruneSubagent!(payload);
}

export async function getSubagent(
  args: Record<string, unknown>,
  ctx: RpcContext,
): Promise<unknown> {
  requireGraphHook(ctx.onGetSubagent, "get_subagent");
  const subagent_id = typeof args.subagent_id === "string" ? args.subagent_id : "";
  if (!subagent_id) throw new Error('"subagent_id" is required');
  return ctx.onGetSubagent!({ subagent_id });
}

export async function resumeSubagent(
  args: Record<string, unknown>,
  ctx: RpcContext,
): Promise<unknown> {
  requireGraphHook(ctx.onResumeSubagent, "resume_subagent");
  const subagent_id = typeof args.subagent_id === "string" ? args.subagent_id : "";
  if (!subagent_id) throw new Error('"subagent_id" is required');
  return ctx.onResumeSubagent!({ subagent_id });
}
