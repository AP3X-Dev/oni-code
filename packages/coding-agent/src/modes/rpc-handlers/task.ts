/**
 * Opt-8 Item #7 — task RPC handler group, extracted from `modes/rpc.ts`
 * as part of the structural split that keeps the dispatch file below
 * the god-object threshold.
 *
 * Handlers take `(args, ctx)` and delegate to runtime-supplied hooks
 * on `RpcContext`. No business logic here — just envelope shape
 * validation + hook presence + delegation. The hook implementations
 * live in `src/runtime.ts::wireRpcContext` (via `src/modes/rpc-wire.ts`).
 */

import { requireGraphHook, type RpcContext } from "../rpc.js";
import type { TaskStatus } from "../../types.js";

export async function taskCreate(
  args: Record<string, unknown>,
  ctx: RpcContext,
): Promise<unknown> {
  requireGraphHook(ctx.onTaskCreate, "task_create");
  const title = typeof args.title === "string" ? args.title : "";
  const payload: {
    title: string;
    description?: string;
    priority?: "low" | "normal" | "high";
    depends_on?: string[];
    assignee_agent_id?: string;
    metadata?: Record<string, unknown>;
  } = { title };
  if (typeof args.description === "string") payload.description = args.description;
  if (args.priority === "low" || args.priority === "normal" || args.priority === "high") {
    payload.priority = args.priority;
  }
  if (Array.isArray(args.depends_on)) {
    payload.depends_on = (args.depends_on as unknown[]).filter(
      (v): v is string => typeof v === "string",
    );
  }
  if (typeof args.assignee_agent_id === "string") payload.assignee_agent_id = args.assignee_agent_id;
  if (typeof args.metadata === "object" && args.metadata !== null) {
    payload.metadata = args.metadata as Record<string, unknown>;
  }
  return ctx.onTaskCreate!(payload);
}

export async function taskUpdate(
  args: Record<string, unknown>,
  ctx: RpcContext,
): Promise<unknown> {
  requireGraphHook(ctx.onTaskUpdate, "task_update");
  const task_id = typeof args.task_id === "string" ? args.task_id : "";
  if (!task_id) throw new Error('"task_id" is required');
  const payload: {
    task_id: string;
    status?: TaskStatus;
    title?: string;
    description?: string;
    priority?: "low" | "normal" | "high";
    metadata_patch?: Record<string, unknown>;
  } = { task_id };
  if (typeof args.status === "string") payload.status = args.status as TaskStatus;
  if (typeof args.title === "string") payload.title = args.title;
  if (typeof args.description === "string") payload.description = args.description;
  if (args.priority === "low" || args.priority === "normal" || args.priority === "high") {
    payload.priority = args.priority;
  }
  if (typeof args.metadata_patch === "object" && args.metadata_patch !== null) {
    payload.metadata_patch = args.metadata_patch as Record<string, unknown>;
  }
  return ctx.onTaskUpdate!(payload);
}

export async function taskList(
  args: Record<string, unknown>,
  ctx: RpcContext,
): Promise<unknown> {
  requireGraphHook(ctx.onTaskList, "task_list");
  const payload: {
    status?: TaskStatus | TaskStatus[];
    assignee_agent_id?: string;
    scope?: "mine" | "all";
    include_terminal?: boolean;
  } = {};
  if (typeof args.status === "string") payload.status = args.status as TaskStatus;
  if (Array.isArray(args.status)) {
    payload.status = (args.status as unknown[]).filter(
      (v): v is TaskStatus => typeof v === "string",
    );
  }
  if (typeof args.assignee_agent_id === "string") payload.assignee_agent_id = args.assignee_agent_id;
  if (args.scope === "mine" || args.scope === "all") payload.scope = args.scope;
  if (args.include_terminal === true) payload.include_terminal = true;
  return ctx.onTaskList!(payload);
}

export async function taskGet(
  args: Record<string, unknown>,
  ctx: RpcContext,
): Promise<unknown> {
  requireGraphHook(ctx.onTaskGet, "task_get");
  const task_id = typeof args.task_id === "string" ? args.task_id : "";
  if (!task_id) throw new Error('"task_id" is required');
  return ctx.onTaskGet!({ task_id });
}

export async function taskStop(
  args: Record<string, unknown>,
  ctx: RpcContext,
): Promise<unknown> {
  requireGraphHook(ctx.onTaskStop, "task_stop");
  const task_id = typeof args.task_id === "string" ? args.task_id : "";
  if (!task_id) throw new Error('"task_id" is required');
  const payload: { task_id: string; reason?: string } = { task_id };
  if (typeof args.reason === "string") payload.reason = args.reason;
  return ctx.onTaskStop!(payload);
}
