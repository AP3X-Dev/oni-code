/**
 * Opt-8 Item #7 — graph-turn RPC handler group. The "live" surface:
 * `prompt` / `steer` / `follow_up` kick the graph, `abort` / `abort_bash`
 * tear it down, `compact` runs a manual compaction and surfaces the
 * resulting S08 metadata, `get_compaction_status` is the read-side
 * inspector, `rollback_turn` invokes the S02 auto-rollback ledger.
 *
 * The `findLastCompactionEntry` helper lives here because `compact`
 * and `get_compaction_status` are its only consumers — previously in
 * `rpc.ts` as a file-private function; moved with its callers in this
 * extraction.
 */

import { requireGraphHook, type RpcContext } from "../rpc.js";
import type { SessionStore } from "../../session-store.js";
import type { SessionEntry } from "../../types.js";

/**
 * S08 — walk the thread's entries newest-first and return the last
 * `compaction` entry, or null if none. `SessionStore.entries` returns
 * oldest-first; we reverse-iterate without building a new array.
 */
function findLastCompactionEntry(
  store: SessionStore,
  threadId: string,
): SessionEntry | null {
  const entries = store.entries(threadId);
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i];
    if (e && e.kind === "compaction") return e;
  }
  return null;
}

export async function promptHandler(
  args: Record<string, unknown>,
  ctx: RpcContext,
): Promise<unknown> {
  requireGraphHook(ctx.onPrompt, "prompt");
  const text = typeof args.text === "string" ? args.text : "";
  const images = Array.isArray(args.images) ? (args.images as unknown[]) : undefined;
  const streaming_behavior =
    args.streaming_behavior === "steer" || args.streaming_behavior === "follow_up"
      ? (args.streaming_behavior as "steer" | "follow_up")
      : undefined;
  await ctx.onPrompt!({
    text,
    ...(images !== undefined ? { images } : {}),
    ...(streaming_behavior !== undefined ? { streaming_behavior } : {}),
  });
  return { accepted: true };
}

export async function steer(
  args: Record<string, unknown>,
  ctx: RpcContext,
): Promise<unknown> {
  requireGraphHook(ctx.onSteer, "steer");
  const text = typeof args.text === "string" ? args.text : "";
  await ctx.onSteer!(text);
  return { accepted: true };
}

export async function followUp(
  args: Record<string, unknown>,
  ctx: RpcContext,
): Promise<unknown> {
  requireGraphHook(ctx.onFollowUp, "follow_up");
  const text = typeof args.text === "string" ? args.text : "";
  await ctx.onFollowUp!(text);
  return { accepted: true };
}

export async function abort(
  _args: Record<string, unknown>,
  ctx: RpcContext,
): Promise<unknown> {
  requireGraphHook(ctx.onAbort, "abort");
  await ctx.onAbort!();
  return { aborted: true };
}

export async function abortBash(
  _args: Record<string, unknown>,
  ctx: RpcContext,
): Promise<unknown> {
  requireGraphHook(ctx.onAbortBash, "abort_bash");
  await ctx.onAbortBash!();
  return { aborted: true };
}

export async function compact(
  args: Record<string, unknown>,
  ctx: RpcContext,
): Promise<unknown> {
  requireGraphHook(ctx.onCompact, "compact");
  const custom = typeof args.custom_instructions === "string" ? args.custom_instructions : undefined;
  await ctx.onCompact!(custom);
  // S08 — extended return shape: surface the most recent compaction
  // entry's restored files + escalation level when a session is active.
  const threadId = ctx.currentSessionId;
  const last = threadId ? findLastCompactionEntry(ctx.sessionStore, threadId) : null;
  return {
    compacted: true,
    thread_id: threadId ?? null,
    summary: last?.payload.summary ?? null,
    restored_files: (last?.payload.restored_files as unknown) ?? [],
    escalation_level: (last?.payload.escalation_level as number | undefined) ?? 0,
  };
}

/**
 * S08 — lightweight inspector for UIs / hook scripts. Returns the most
 * recent compaction entry's metadata plus a truncated summary preview.
 */
export async function getCompactionStatus(
  args: Record<string, unknown>,
  ctx: RpcContext,
): Promise<unknown> {
  const threadId = (typeof args.thread_id === "string" && args.thread_id.length > 0)
    ? args.thread_id
    : ctx.currentSessionId;
  if (!threadId) {
    return {
      last_compaction_at: null,
      summary_preview: null,
      escalation_level: 0,
      restore_files_count: 0,
    };
  }
  const last = findLastCompactionEntry(ctx.sessionStore, threadId);
  if (!last) {
    return {
      last_compaction_at: null,
      summary_preview: null,
      escalation_level: 0,
      restore_files_count: 0,
    };
  }
  const summary = typeof last.payload.summary === "string" ? last.payload.summary : "";
  const restored = Array.isArray(last.payload.restored_files)
    ? (last.payload.restored_files as unknown[]).length
    : 0;
  const level = typeof last.payload.escalation_level === "number"
    ? last.payload.escalation_level
    : 0;
  return {
    last_compaction_at: last.created_at,
    summary_preview: summary.slice(0, 200),
    escalation_level: level,
    restore_files_count: restored,
  };
}

/** S02 — explicit rollback of the current (or named) turn's ledger. */
export async function rollbackTurn(
  args: Record<string, unknown>,
  ctx: RpcContext,
): Promise<unknown> {
  requireGraphHook(ctx.onRollbackTurn, "rollback_turn");
  const payload: { agent_id?: string; turn_index?: number; reason?: string } = {};
  if (typeof args.agent_id === "string") payload.agent_id = args.agent_id;
  if (typeof args.turn_index === "number") payload.turn_index = args.turn_index;
  if (typeof args.reason === "string") payload.reason = args.reason;
  return ctx.onRollbackTurn!(payload);
}
