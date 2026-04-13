/**
 * S11 — reconstruct the active-task Map from SessionStore entries on
 * `setThreadId`. Walks `task_create` + `task_update` entries in chronological
 * order and rebuilds each task's final state.
 *
 * Source of truth: the append log. Runtime's in-memory Map is a materialized
 * view — on crash or thread switch, we rebuild from entries. Matches the S09
 * reconstruction philosophy.
 */

import type { SessionStore } from "../session-store.js";
import type { TaskRecord, TaskStatus } from "../types.js";
import { applyUpdate } from "./task-record.js";

const TERMINAL: ReadonlySet<TaskStatus> = new Set([
  "completed",
  "failed",
  "cancelled",
]);

/**
 * S11 — walk the append log for a thread, rebuild the active-task Map.
 *
 * Malformed entries are best-effort skipped (never throw out of
 * reconstruction; a logging side-channel would be nice but isn't part of S11).
 * Returned Map contains ALL reconstructed tasks (including terminal) —
 * filtering by terminal happens in `TaskList`.
 */
export function reconstructTaskState(
  sessionStore: SessionStore | undefined,
  threadId: string,
): Map<string, TaskRecord> {
  const out = new Map<string, TaskRecord>();
  if (!sessionStore) return out;
  let entries;
  try {
    entries = sessionStore.entries(threadId);
  } catch {
    return out;
  }
  for (const entry of entries) {
    if (entry.kind === "task_create") {
      const p = entry.payload as Partial<TaskRecord> & Record<string, unknown>;
      const task = coerceCreatePayload(p);
      if (task) out.set(task.task_id, task);
      continue;
    }
    if (entry.kind === "task_update") {
      const p = entry.payload as Record<string, unknown>;
      const task_id = typeof p.task_id === "string" ? p.task_id : null;
      const diff = (p.diff as Partial<TaskRecord>) ?? null;
      if (!task_id || !diff) continue;
      const prev = out.get(task_id);
      if (!prev) continue;
      try {
        // Reconstruct status change (skip validation: the log is trusted
        // history; replaying strict rules here would reject legitimate
        // transitions authored by earlier code paths we don't need to second-
        // guess).
        const next = { ...prev } as unknown as Record<string, unknown>;
        for (const [k, v] of Object.entries(diff)) {
          if (v === undefined) continue;
          // Metadata is fully replaced when present in diff (we store the
          // merged result, not a sub-patch).
          next[k] = v;
        }
        // Stamp completed_at if transition entered terminal and the diff
        // didn't carry one (defensive).
        const nextStatus = next.status as TaskStatus;
        if (nextStatus !== prev.status && TERMINAL.has(nextStatus)) {
          if (typeof next.completed_at !== "string") {
            next.completed_at =
              typeof diff.updated_at === "string" ? diff.updated_at : (next.updated_at as string);
          }
        }
        if (typeof next.updated_at !== "string") {
          // Fallback to created_at of this entry.
          next.updated_at = new Date(entry.created_at).toISOString();
        }
        out.set(task_id, next as unknown as TaskRecord);
      } catch {
        // Malformed diff — skip this entry.
        continue;
      }
    }
  }
  return out;
}

/**
 * Coerce a `task_create` payload into a `TaskRecord`. Returns null for
 * malformed payloads (missing task_id / title).
 */
function coerceCreatePayload(
  p: Partial<TaskRecord> & Record<string, unknown>,
): TaskRecord | null {
  if (typeof p.task_id !== "string" || p.task_id.length === 0) return null;
  if (typeof p.title !== "string" || p.title.length === 0) return null;
  const task: TaskRecord = {
    task_id: p.task_id,
    title: p.title,
    status: (typeof p.status === "string" ? p.status : "pending") as TaskRecord["status"],
    priority: (typeof p.priority === "string" ? p.priority : "normal") as TaskRecord["priority"],
    creator_agent_id: typeof p.creator_agent_id === "string" ? p.creator_agent_id : "",
    assignee_agent_id:
      typeof p.assignee_agent_id === "string"
        ? p.assignee_agent_id
        : typeof p.creator_agent_id === "string"
          ? p.creator_agent_id
          : "",
    depends_on: Array.isArray(p.depends_on)
      ? p.depends_on.filter((x): x is string => typeof x === "string")
      : [],
    metadata:
      typeof p.metadata === "object" && p.metadata !== null
        ? { ...(p.metadata as Record<string, unknown>) }
        : {},
    created_at:
      typeof p.created_at === "string" ? p.created_at : new Date().toISOString(),
    updated_at:
      typeof p.updated_at === "string"
        ? p.updated_at
        : typeof p.created_at === "string"
          ? p.created_at
          : new Date().toISOString(),
    thread_id: typeof p.thread_id === "string" ? p.thread_id : "",
  };
  if (typeof p.description === "string") task.description = p.description;
  if (typeof p.completed_at === "string") task.completed_at = p.completed_at;
  return task;
}

// Avoid `applyUpdate` unused-import noise (future: switch reconstructor to
// replay through `applyUpdate` once validation is made optional).
void applyUpdate;
