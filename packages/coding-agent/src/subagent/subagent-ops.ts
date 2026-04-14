/**
 * Subagent orchestration ops extracted from `AgentRuntime`. Part of
 * the runtime-internals refactor
 * (`clean-room/parity/runtime-internals-refactor-prp.md`).
 *
 * Each function takes the parent `AgentRuntime` as its first
 * parameter and reads its state via the typed `_internals()` /
 * `_internalsMut()` contract. Runtime methods of the same name are
 * thin pass-throughs so the public surface stays unchanged.
 */

import type { AgentRuntime } from "../runtime.js";
import type {
  SubagentExecutionMode,
  SubagentHandle,
  SubagentStatus,
} from "../types.js";

/**
 * S12-extended — enqueue a user-level follow-up message into a
 * running subagent's S09 queue. When `wait: true` blocks the parent
 * until the subagent's next `turn_end` (capped by `timeout_ms` or
 * `settings.subagent.send_message_wait_ms`).
 *
 * Errors: ESUBAGENT_NOT_FOUND (unknown id), ESUBAGENT_TERMINAL
 * (already terminal), ESUBAGENT_WAIT_TIMEOUT (wait timed out).
 */
export async function sendMessageToSubagent(
  runtime: AgentRuntime,
  args: {
    subagent_id: string;
    message: string;
    wait?: boolean;
    timeout_ms?: number;
  },
): Promise<{
  subagent_id: string;
  enqueued_item_id?: string;
  waited: boolean;
  timed_out: boolean;
}> {
  const internals = runtime._internals();
  const handle = internals.subagents.get(args.subagent_id);
  if (!handle) {
    throw new Error(`ESUBAGENT_NOT_FOUND: no subagent with id ${args.subagent_id}`);
  }
  if (
    handle.meta.status === "completed" ||
    handle.meta.status === "failed" ||
    handle.meta.status === "aborted"
  ) {
    throw new Error(
      `ESUBAGENT_TERMINAL: subagent ${args.subagent_id} is in terminal state "${handle.meta.status}"`,
    );
  }
  // Snapshot the subagent's follow_up queue BEFORE enqueue so we can find
  // the new item id for the response payload.
  const before = new Set(handle.runtime.queueSnapshot.follow_up.map((x) => x.id));
  try {
    handle.runtime.followUpMsg(args.message);
  } catch (e) {
    throw new Error(`ESUBAGENT_ENQUEUE_FAILED: ${(e as Error).message ?? "unknown"}`);
  }
  const after = handle.runtime.queueSnapshot.follow_up;
  const newItem = after.find((x) => !before.has(x.id));
  // Persist a subagent_message entry on the subagent's thread, direction
  // parent_to_sub, so lineage reconstructors can replay the message.
  const sessionStore = internals.deps.sessionStore;
  if (sessionStore) {
    try {
      sessionStore.appendEntry({
        thread_id: handle.meta.subagent_thread_id,
        parent_id: sessionStore.getLeaf(handle.meta.subagent_thread_id),
        kind: "subagent_message",
        payload: {
          subagent_id: handle.meta.subagent_id,
          parent_agent_id: internals.agentId,
          direction: "parent_to_sub",
          message: args.message,
          item_id: newItem?.id,
          sent_at: Date.now(),
        },
      });
    } catch {
      /* best-effort */
    }
  }
  internals.deps.emit({
    type: "subagent_message_sent",
    subagent_id: handle.meta.subagent_id,
    subagent_thread_id: handle.meta.subagent_thread_id,
    direction: "parent_to_sub",
    message: args.message,
    item_id: newItem?.id,
  });

  if (!args.wait) {
    const out: {
      subagent_id: string;
      enqueued_item_id?: string;
      waited: boolean;
      timed_out: boolean;
    } = {
      subagent_id: handle.meta.subagent_id,
      waited: false,
      timed_out: false,
    };
    if (newItem?.id) out.enqueued_item_id = newItem.id;
    return out;
  }
  // Wait path: block until next turn_end OR terminal OR timeout.
  const capMs = internals.deps.settings?.subagent?.send_message_wait_ms ?? 120_000;
  const timeoutMs = Math.min(args.timeout_ms ?? capMs, capMs);
  let timedOut = false;
  await new Promise<void>((resolve) => {
    let settled = false;
    const settle = () => {
      if (settled) return;
      settled = true;
      resolve();
    };
    handle.turnEndWaiters.push(settle);
    void handle.terminalPromise?.then(() => settle());
    setTimeout(() => {
      if (!settled) {
        timedOut = true;
        const idx = handle.turnEndWaiters.indexOf(settle);
        if (idx !== -1) handle.turnEndWaiters.splice(idx, 1);
        settle();
      }
    }, timeoutMs);
  });
  const out: {
    subagent_id: string;
    enqueued_item_id?: string;
    waited: boolean;
    timed_out: boolean;
  } = {
    subagent_id: handle.meta.subagent_id,
    waited: true,
    timed_out: timedOut,
  };
  if (newItem?.id) out.enqueued_item_id = newItem.id;
  return out;
}

/**
 * S12-extended — block until the subagent reaches a terminal state
 * or the timeout fires. Returns the final handle metadata.
 *
 * Errors: ESUBAGENT_NOT_FOUND, ESUBAGENT_WAIT_TIMEOUT.
 */
export async function waitSubagent(
  runtime: AgentRuntime,
  args: { subagent_id: string; timeout_ms?: number },
): Promise<{
  handle: SubagentHandle;
  status: SubagentStatus;
  halt_reason?: string;
}> {
  const handle = runtime._internals().subagents.get(args.subagent_id);
  if (!handle) {
    throw new Error(`ESUBAGENT_NOT_FOUND: no subagent with id ${args.subagent_id}`);
  }
  if (
    handle.meta.status === "completed" ||
    handle.meta.status === "failed" ||
    handle.meta.status === "aborted"
  ) {
    const out: {
      handle: SubagentHandle;
      status: SubagentStatus;
      halt_reason?: string;
    } = {
      handle: { ...handle.meta },
      status: handle.meta.status,
    };
    if (handle.meta.halt_reason !== undefined) out.halt_reason = handle.meta.halt_reason;
    return out;
  }
  const timeoutMs = args.timeout_ms ?? 120_000;
  const timeout = new Promise<"timeout">((resolve) =>
    setTimeout(() => resolve("timeout"), timeoutMs),
  );
  const raceResult = await Promise.race([
    handle.terminalPromise?.then((r) => r) ?? new Promise(() => {}),
    timeout,
  ]);
  if (raceResult === "timeout") {
    throw new Error(
      `ESUBAGENT_WAIT_TIMEOUT: waitSubagent ${args.subagent_id} timed out after ${timeoutMs}ms`,
    );
  }
  const out: {
    handle: SubagentHandle;
    status: SubagentStatus;
    halt_reason?: string;
  } = {
    handle: { ...handle.meta },
    status: handle.meta.status,
  };
  if (handle.meta.halt_reason !== undefined) out.halt_reason = handle.meta.halt_reason;
  return out;
}

/**
 * S12-extended — return handles for spawned subagents.
 * Scope:
 *   - "direct" (default): just this runtime's `_subagents` map.
 *   - "lineage": walk SessionStore from self; reconstruct handles
 *     for descendants not currently live in memory.
 */
export function listSubagents(
  runtime: AgentRuntime,
  args?: { scope?: "direct" | "lineage" },
): SubagentHandle[] {
  const scope = args?.scope ?? "direct";
  const internals = runtime._internals();
  if (scope === "direct") {
    const out: SubagentHandle[] = [];
    for (const h of internals.subagents.values()) {
      out.push({ ...h.meta });
    }
    return out.sort((a, b) =>
      a.started_at < b.started_at ? -1 : a.started_at > b.started_at ? 1 : 0,
    );
  }
  // Lineage: walk SessionStore from self.
  const sessionStore = internals.deps.sessionStore;
  if (!sessionStore) {
    return listSubagents(runtime, { scope: "direct" });
  }
  const lineageIds = sessionStore.walkAgentLineage(internals.agentId);
  const descendants = lineageIds.slice(1);
  if (descendants.length === 0) return [];

  const byId = new Map<string, SubagentHandle>();
  for (const h of internals.subagents.values()) {
    byId.set(h.meta.subagent_id, { ...h.meta });
  }
  const threadsToScan = new Set<string>();
  threadsToScan.add(internals.activeThreadId);
  for (const h of internals.subagents.values()) {
    threadsToScan.add(h.meta.subagent_thread_id);
  }
  const needed = new Set(descendants.filter((id) => !byId.has(id)));
  if (needed.size > 0) {
    for (const tid of threadsToScan) {
      if (needed.size === 0) break;
      const entries = sessionStore.entries(tid);
      for (const e of entries) {
        const payload = e.payload as Record<string, unknown>;
        if (e.kind === "subagent_spawn") {
          const sid = typeof payload.subagent_id === "string" ? payload.subagent_id : null;
          if (sid && needed.has(sid)) {
            const stid = typeof payload.subagent_thread_id === "string" ? payload.subagent_thread_id : "";
            const pa = typeof payload.parent_agent_id === "string" ? payload.parent_agent_id : "";
            const em = typeof payload.execution_mode === "string" ? payload.execution_mode : "sync";
            byId.set(sid, {
              subagent_id: sid,
              subagent_thread_id: stid,
              agent_role: "subagent",
              parent_agent_id: pa,
              parent_thread_id: tid,
              execution_mode: em as SubagentExecutionMode,
              status: "running",
              started_at: new Date(e.created_at ?? Date.now()).toISOString(),
              metadata: (payload.metadata as Record<string, unknown> | undefined) ?? {},
              needs_resume: true,
            });
            threadsToScan.add(stid);
            needed.delete(sid);
          }
        }
      }
    }
    // Second pass: scan for terminal entries to update status.
    for (const tid of threadsToScan) {
      const entries = sessionStore.entries(tid);
      for (const e of entries) {
        if (e.kind !== "subagent_end" && e.kind !== "subagent_aborted") continue;
        const payload = e.payload as Record<string, unknown>;
        const sid = typeof payload.subagent_id === "string" ? payload.subagent_id : null;
        if (!sid) continue;
        const existing = byId.get(sid);
        if (!existing) continue;
        if (e.kind === "subagent_aborted") {
          existing.status = "aborted";
        } else {
          const statusStr = typeof payload.status === "string" ? payload.status : "completed";
          existing.status = statusStr as SubagentStatus;
        }
        if (typeof payload.halt_reason === "string") existing.halt_reason = payload.halt_reason;
        if (typeof payload.summary === "string") existing.summary = payload.summary;
        existing.needs_resume = false;
      }
    }
  }
  return descendants
    .map((id) => byId.get(id))
    .filter((h): h is SubagentHandle => h !== undefined)
    .sort((a, b) =>
      a.started_at < b.started_at ? -1 : a.started_at > b.started_at ? 1 : 0,
    );
}

/**
 * S12-extended + S12b — drop a terminal subagent handle from
 * `_subagents`. Non-terminal subagents are rejected with
 * ESUBAGENT_NON_TERMINAL. `remove_worktree: true` shells
 * `git worktree remove --force` when the handle was spawned
 * under execution_mode: "worktree".
 */
export async function pruneSubagent(
  runtime: AgentRuntime,
  args: { subagent_id: string; remove_worktree?: boolean },
): Promise<{ subagent_id: string; pruned: boolean; worktree_removed?: boolean }> {
  const internals = runtime._internals();
  const handle = internals.subagents.get(args.subagent_id);
  if (!handle) {
    throw new Error(`ESUBAGENT_NOT_FOUND: no subagent with id ${args.subagent_id}`);
  }
  if (
    handle.meta.status !== "completed" &&
    handle.meta.status !== "failed" &&
    handle.meta.status !== "aborted"
  ) {
    throw new Error(
      `ESUBAGENT_NON_TERMINAL: subagent ${args.subagent_id} is "${handle.meta.status}"; abort before pruning`,
    );
  }
  let worktreeRemoved = false;
  if (args.remove_worktree === true && handle.meta.worktree_path) {
    const wt = await import("./worktree.js");
    try {
      await wt.removeWorktree(runtime.cwd, handle.meta.worktree_path);
      worktreeRemoved = true;
    } catch (e) {
      if (e instanceof wt.WorktreeError) {
        throw new Error(`${e.code}: ${e.message}`);
      }
      throw e;
    }
  }
  runtime._internalsMut().dropSubagent(args.subagent_id);
  internals.deps.emit({
    type: "subagent_pruned",
    subagent_id: handle.meta.subagent_id,
    subagent_thread_id: handle.meta.subagent_thread_id,
    status: handle.meta.status,
    ...(worktreeRemoved ? { worktree_removed: true } : {}),
  });
  const out: { subagent_id: string; pruned: boolean; worktree_removed?: boolean } = {
    subagent_id: args.subagent_id,
    pruned: true,
  };
  if (worktreeRemoved) out.worktree_removed = true;
  return out;
}
