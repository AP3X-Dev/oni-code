/**
 * Opt-8 Item #7 — bash-task RPC handler group (S04). Covers
 * bash_task_list / bash_task_get / bash_task_kill. Pure delegates to
 * runtime-supplied hooks.
 */

import { requireGraphHook, type RpcContext } from "../rpc.js";

export async function bashTaskList(
  args: Record<string, unknown>,
  ctx: RpcContext,
): Promise<unknown> {
  requireGraphHook(ctx.onBashTaskList, "bash_task_list");
  const payload: { agent_id?: string; state?: "running" | "finished" } = {};
  if (typeof args.agent_id === "string") payload.agent_id = args.agent_id;
  if (args.state === "running" || args.state === "finished") payload.state = args.state;
  return ctx.onBashTaskList!(payload);
}

export async function bashTaskGet(
  args: Record<string, unknown>,
  ctx: RpcContext,
): Promise<unknown> {
  requireGraphHook(ctx.onBashTaskGet, "bash_task_get");
  const task_id = typeof args.task_id === "string" ? args.task_id : "";
  if (!task_id) throw new Error('"task_id" is required');
  return ctx.onBashTaskGet!({ task_id });
}

export async function bashTaskKill(
  args: Record<string, unknown>,
  ctx: RpcContext,
): Promise<unknown> {
  requireGraphHook(ctx.onBashTaskKill, "bash_task_kill");
  const task_id = typeof args.task_id === "string" ? args.task_id : "";
  if (!task_id) throw new Error('"task_id" is required');
  const payload: { task_id: string; signal?: "SIGTERM" | "SIGKILL" } = { task_id };
  if (args.signal === "SIGTERM" || args.signal === "SIGKILL") payload.signal = args.signal;
  return ctx.onBashTaskKill!(payload);
}
