/**
 * S11 — TaskRecord validation + transition helpers. Pure functions; used by
 * both `runtime.taskCreate/Update` and `reconstructTaskState`.
 */

import type {
  TaskPriority,
  TaskRecord,
  TaskStatus,
} from "../types.js";

/**
 * S11 — thrown on arg-shape violations (empty title, bad priority, etc.).
 * The tool wrapper converts these to `ETASK_INVALID_ARG` tool-results.
 */
export class TaskValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TaskValidationError";
  }
}

/** Terminal statuses — once set, no further transitions allowed. */
const TERMINAL: ReadonlySet<TaskStatus> = new Set([
  "completed",
  "failed",
  "cancelled",
]);

const PRIORITIES: ReadonlySet<TaskPriority> = new Set([
  "low",
  "normal",
  "high",
]);

/** Maximum title length; keeps sidebar UI sensible. */
const MAX_TITLE_LENGTH = 200;

/**
 * S11 — enumerate allowed transitions per OQ-1/OQ-2. Same-state is always
 * allowed (no-op handling is separate via `isNoop`).
 */
const ALLOWED: Record<TaskStatus, ReadonlySet<TaskStatus>> = {
  pending: new Set<TaskStatus>(["pending", "in_progress", "cancelled"]),
  in_progress: new Set<TaskStatus>([
    "in_progress",
    "completed",
    "failed",
    "cancelled",
    "pending",
  ]),
  completed: new Set<TaskStatus>(["completed"]),
  failed: new Set<TaskStatus>(["failed"]),
  cancelled: new Set<TaskStatus>(["cancelled"]),
};

/**
 * S11 — validate a proposed status transition. Throws `Error` with
 * `ETASK_TERMINAL` or `ETASK_INVALID_TRANSITION` prefix on failure.
 */
export function validateTransition(prev: TaskStatus, next: TaskStatus): void {
  if (prev === next) return;
  if (TERMINAL.has(prev)) {
    throw new Error(
      `ETASK_TERMINAL: cannot transition task in terminal status "${prev}" to "${next}"`,
    );
  }
  const allowed = ALLOWED[prev];
  if (!allowed.has(next)) {
    throw new Error(
      `ETASK_INVALID_TRANSITION: cannot transition from "${prev}" to "${next}"`,
    );
  }
}

/**
 * S11 — detect a same-status, same-fields patch so callers can short-circuit
 * without writing a `task_update` entry or firing hooks.
 */
export function isNoop(
  prev: TaskRecord,
  patch: {
    task_id: string;
    status?: TaskStatus;
    title?: string;
    description?: string;
    priority?: TaskPriority;
    metadata_patch?: Record<string, unknown>;
  },
): boolean {
  if (patch.status !== undefined && patch.status !== prev.status) return false;
  if (patch.title !== undefined && patch.title !== prev.title) return false;
  if (patch.description !== undefined && patch.description !== prev.description) return false;
  if (patch.priority !== undefined && patch.priority !== prev.priority) return false;
  if (patch.metadata_patch !== undefined) {
    const entries = Object.entries(patch.metadata_patch);
    for (const [k, v] of entries) {
      if (prev.metadata[k] !== v) return false;
    }
  }
  return true;
}

/**
 * S11 — normalize TaskCreate args into a `TaskRecord` template (caller fills
 * `task_id` + timestamps). Throws `TaskValidationError` on empty title / bad
 * priority / bad depends_on shape.
 */
export function normalizeCreateArgs(
  args: {
    title?: unknown;
    description?: unknown;
    priority?: unknown;
    depends_on?: unknown;
    assignee_agent_id?: unknown;
    metadata?: unknown;
  },
  creatorAgentId: string,
  threadId: string,
): Omit<TaskRecord, "task_id" | "created_at" | "updated_at"> {
  const title = typeof args.title === "string" ? args.title.trim() : "";
  if (title.length === 0 || title.length > MAX_TITLE_LENGTH) {
    throw new TaskValidationError(
      `ETASK_INVALID_ARG: title required, 1-${MAX_TITLE_LENGTH} chars`,
    );
  }
  let priority: TaskPriority = "normal";
  if (args.priority !== undefined) {
    if (typeof args.priority !== "string" || !PRIORITIES.has(args.priority as TaskPriority)) {
      throw new TaskValidationError(
        `ETASK_INVALID_ARG: priority must be "low" | "normal" | "high"`,
      );
    }
    priority = args.priority as TaskPriority;
  }
  const depends_on: string[] = [];
  if (args.depends_on !== undefined) {
    if (!Array.isArray(args.depends_on)) {
      throw new TaskValidationError(`ETASK_INVALID_ARG: depends_on must be string[]`);
    }
    for (const v of args.depends_on) {
      if (typeof v !== "string") {
        throw new TaskValidationError(`ETASK_INVALID_ARG: depends_on entries must be strings`);
      }
      depends_on.push(v);
    }
  }
  let assignee: string = creatorAgentId;
  if (args.assignee_agent_id !== undefined) {
    if (typeof args.assignee_agent_id !== "string" || args.assignee_agent_id.trim().length === 0) {
      throw new TaskValidationError(
        `ETASK_INVALID_ARG: assignee_agent_id must be a non-empty string`,
      );
    }
    assignee = args.assignee_agent_id;
  }
  const metadata: Record<string, unknown> =
    typeof args.metadata === "object" && args.metadata !== null
      ? { ...(args.metadata as Record<string, unknown>) }
      : {};
  const description =
    typeof args.description === "string" && args.description.length > 0
      ? args.description
      : undefined;
  const base: Omit<TaskRecord, "task_id" | "created_at" | "updated_at"> = {
    title,
    status: "pending",
    priority,
    creator_agent_id: creatorAgentId,
    assignee_agent_id: assignee,
    depends_on,
    metadata,
    thread_id: threadId,
  };
  if (description !== undefined) base.description = description;
  return base;
}

/**
 * S11 — apply a TaskUpdate patch to a `TaskRecord`, returning a fresh record.
 * Validates the transition first (throws on invalid). Stamps `updated_at` to
 * `now`; sets `completed_at` when transitioning into a terminal status.
 */
export function applyUpdate(
  prev: TaskRecord,
  patch: {
    task_id: string;
    status?: TaskStatus;
    title?: string;
    description?: string;
    priority?: TaskPriority;
    metadata_patch?: Record<string, unknown>;
  },
  now: string = new Date().toISOString(),
): TaskRecord {
  if (patch.status !== undefined) {
    validateTransition(prev.status, patch.status);
  }
  if (patch.priority !== undefined && !PRIORITIES.has(patch.priority)) {
    throw new TaskValidationError(
      `ETASK_INVALID_ARG: priority must be "low" | "normal" | "high"`,
    );
  }
  if (patch.title !== undefined) {
    const trimmed = patch.title.trim();
    if (trimmed.length === 0 || trimmed.length > MAX_TITLE_LENGTH) {
      throw new TaskValidationError(
        `ETASK_INVALID_ARG: title required, 1-${MAX_TITLE_LENGTH} chars`,
      );
    }
  }
  const next: TaskRecord = { ...prev };
  if (patch.status !== undefined) next.status = patch.status;
  if (patch.title !== undefined) next.title = patch.title.trim();
  if (patch.description !== undefined) next.description = patch.description;
  if (patch.priority !== undefined) next.priority = patch.priority;
  if (patch.metadata_patch !== undefined) {
    next.metadata = { ...prev.metadata, ...patch.metadata_patch };
  }
  next.updated_at = now;
  // Stamp completed_at on transitions into terminal status; unset when
  // reverting from in_progress (pending is non-terminal).
  if (next.status !== prev.status) {
    if (TERMINAL.has(next.status)) {
      next.completed_at = now;
    } else {
      delete next.completed_at;
    }
  }
  return next;
}

/**
 * S11 — compute a shallow diff between prev and next for SessionEntry
 * storage. Only changed top-level keys are returned (plus `updated_at`
 * always, so replay is deterministic).
 */
export function diffForUpdate(
  prev: TaskRecord,
  next: TaskRecord,
): Partial<TaskRecord> {
  const d: Partial<TaskRecord> = {};
  const keys: Array<keyof TaskRecord> = [
    "title",
    "description",
    "status",
    "priority",
    "assignee_agent_id",
    "depends_on",
    "metadata",
    "completed_at",
  ];
  for (const k of keys) {
    if (prev[k] !== next[k]) {
      // Object-typed fields: JSON-compare. Cheap and deterministic for
      // S11 scale.
      if (
        typeof prev[k] === "object" &&
        typeof next[k] === "object" &&
        JSON.stringify(prev[k]) === JSON.stringify(next[k])
      ) {
        continue;
      }
      (d as Record<string, unknown>)[k] = next[k];
    }
  }
  d.updated_at = next.updated_at;
  return d;
}

/** S11 — true when the transition enters a terminal status. */
export function isTerminal(status: TaskStatus): boolean {
  return TERMINAL.has(status);
}
