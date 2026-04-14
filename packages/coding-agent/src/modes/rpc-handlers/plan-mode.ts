/**
 * Opt-8 Item #7 — plan-mode RPC handler group (S10). Covers
 * enter_plan_mode / exit_plan_mode / rollback_plan (delegates) plus
 * list_plans / get_plan (synthesize plan snapshots from SessionStore
 * entries — no runtime hook needed).
 */

import { requireGraphHook, type RpcContext } from "../rpc.js";
import type { PlanSummary } from "../../types.js";

export async function enterPlanMode(
  args: Record<string, unknown>,
  ctx: RpcContext,
): Promise<unknown> {
  requireGraphHook(ctx.onEnterPlanMode, "enter_plan_mode");
  const payload: { plan_description?: string } = {};
  if (typeof args.plan_description === "string") {
    payload.plan_description = args.plan_description;
  }
  return ctx.onEnterPlanMode!(payload);
}

export async function exitPlanMode(
  args: Record<string, unknown>,
  ctx: RpcContext,
): Promise<unknown> {
  requireGraphHook(ctx.onExitPlanMode, "exit_plan_mode");
  const approved = args.approved === true;
  const payload: { approved: boolean; plan_summary?: string } = { approved };
  if (typeof args.plan_summary === "string") {
    payload.plan_summary = args.plan_summary;
  }
  return ctx.onExitPlanMode!(payload);
}

export async function rollbackPlan(
  args: Record<string, unknown>,
  ctx: RpcContext,
): Promise<unknown> {
  requireGraphHook(ctx.onRollbackPlan, "rollback_plan");
  const payload: { plan_id?: string; reason?: string } = {};
  if (typeof args.plan_id === "string") payload.plan_id = args.plan_id;
  if (typeof args.reason === "string") payload.reason = args.reason;
  return ctx.onRollbackPlan!(payload);
}

export async function listPlans(
  args: Record<string, unknown>,
  ctx: RpcContext,
): Promise<unknown> {
  const threadId = typeof args.thread_id === "string" ? args.thread_id : ctx.currentSessionId;
  if (!threadId) return { plans: [] };
  const statusFilter =
    typeof args.status === "string" ? (args.status as string) : undefined;
  const entries = ctx.sessionStore.entries(threadId);
  // Build plan snapshots keyed by plan_id from plan_mode_start entries;
  // walk subsequent entries for status transitions.
  const plans = new Map<string, PlanSummary>();
  for (const e of entries) {
    if (e.kind === "plan_mode_start") {
      const p = e.payload as Record<string, unknown>;
      const plan_id = typeof p.plan_id === "string" ? p.plan_id : "";
      if (!plan_id) continue;
      plans.set(plan_id, {
        plan_id,
        status: "drafting",
        agent_id: typeof p.agent_id === "string" ? p.agent_id : "",
        created_at: e.created_at,
        ...(typeof p.plan_file_path === "string"
          ? { plan_file_path: p.plan_file_path }
          : {}),
      });
    } else if (e.kind === "plan_mode_end") {
      const p = e.payload as Record<string, unknown>;
      const plan_id = typeof p.plan_id === "string" ? p.plan_id : "";
      const target = plans.get(plan_id);
      if (!target) continue;
      const approved = p.approved === true;
      target.status = approved ? "approved" : "aborted";
      if (approved) target.approved_at = e.created_at;
    } else if (e.kind === "plan_rollback") {
      const p = e.payload as Record<string, unknown>;
      const plan_id = typeof p.plan_id === "string" ? p.plan_id : "";
      const target = plans.get(plan_id);
      if (!target) continue;
      target.status = "rolled_back";
      target.rolled_back_at = e.created_at;
    }
  }
  const out = Array.from(plans.values());
  return {
    plans: statusFilter ? out.filter((p) => p.status === statusFilter) : out,
  };
}

export async function getPlan(
  args: Record<string, unknown>,
  ctx: RpcContext,
): Promise<unknown> {
  const plan_id = typeof args.plan_id === "string" ? args.plan_id : "";
  if (!plan_id) throw new Error('"plan_id" is required');
  const threadId = typeof args.thread_id === "string" ? args.thread_id : ctx.currentSessionId;
  if (!threadId) throw new Error("no active session");
  const entries = ctx.sessionStore.entries(threadId);
  const start = entries.find(
    (e) =>
      e.kind === "plan_mode_start" &&
      (e.payload as Record<string, unknown>).plan_id === plan_id,
  );
  if (!start) {
    return { plan_id, metadata: null, body: null, found: false };
  }
  const startPayload = start.payload as Record<string, unknown>;
  const planPath =
    typeof startPayload.plan_file_path === "string"
      ? startPayload.plan_file_path
      : null;
  let body: string | null = null;
  let metadata: Record<string, unknown> | null = null;
  if (planPath) {
    const { readPlanFile } = await import("../../plan-mode/plan-file.js");
    const parsed = await readPlanFile(planPath);
    if (parsed) {
      body = parsed.body;
      metadata = parsed.metadata as unknown as Record<string, unknown>;
    }
  }
  return {
    plan_id,
    metadata,
    body,
    plan_file_path: planPath,
    start_entry: start,
    found: true,
  };
}
