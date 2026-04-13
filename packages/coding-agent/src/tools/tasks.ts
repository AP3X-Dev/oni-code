/**
 * S11 — TaskCreate / TaskUpdate / TaskList / TaskGet / TaskStop built-in
 * tools. Thin async wrappers over `runtime.task*` methods. Caller identity
 * is pulled from `state.agent_id`. All five are read-side (never denied by
 * plan mode — task tracking is a planning surface).
 */

import type { AgentRuntime } from "../runtime.js";
import type {
  TaskRecord,
  TaskPriority,
  TaskStatus,
} from "../types.js";
import type { CoreToolResult } from "./read.js";

export type TaskToolDeps = {
  /** Late-bound runtime accessor — tools register before runtime construction. */
  runtime: () => AgentRuntime | null;
};

// ---------------------------------------------------------------------------
// JSON-schema parameters
// ---------------------------------------------------------------------------

export const TASK_CREATE_PARAMETERS = {
  type: "object" as const,
  properties: {
    title: {
      type: "string",
      description: "Short task title (1-200 chars).",
    },
    description: {
      type: "string",
      description: "Optional longer description.",
    },
    priority: {
      type: "string",
      enum: ["low", "normal", "high"],
      description: "Descriptive priority label (no auto-scheduling in S11).",
    },
    depends_on: {
      type: "array",
      items: { type: "string" },
      description:
        "Task IDs this task depends on. Informational in S11 — not enforced for transitions.",
    },
    assignee_agent_id: {
      type: "string",
      description: "Agent that owns this task. Defaults to the creator.",
    },
    metadata: {
      type: "object",
      additionalProperties: true,
    },
  },
  required: ["title"],
  additionalProperties: false,
};

export const TASK_UPDATE_PARAMETERS = {
  type: "object" as const,
  properties: {
    task_id: { type: "string" },
    status: {
      type: "string",
      enum: ["pending", "in_progress", "completed", "failed", "cancelled"],
    },
    title: { type: "string" },
    description: { type: "string" },
    priority: { type: "string", enum: ["low", "normal", "high"] },
    metadata_patch: { type: "object", additionalProperties: true },
  },
  required: ["task_id"],
  additionalProperties: false,
};

export const TASK_LIST_PARAMETERS = {
  type: "object" as const,
  properties: {
    status: {
      description:
        "Single status or array of statuses to filter. When supplied, overrides include_terminal default.",
    },
    assignee_agent_id: { type: "string" },
    scope: { type: "string", enum: ["mine", "all"] },
    include_terminal: { type: "boolean" },
  },
  additionalProperties: false,
};

export const TASK_GET_PARAMETERS = {
  type: "object" as const,
  properties: {
    task_id: { type: "string" },
  },
  required: ["task_id"],
  additionalProperties: false,
};

export const TASK_STOP_PARAMETERS = {
  type: "object" as const,
  properties: {
    task_id: { type: "string" },
    reason: { type: "string" },
  },
  required: ["task_id"],
  additionalProperties: false,
};

// ---------------------------------------------------------------------------
// Tool handler factories
// ---------------------------------------------------------------------------

/**
 * Extract the caller's agent_id from graph state. Falls back to the
 * runtime's own agent_id so RPC-path invocations still work. Empty string
 * is a sentinel the runtime handles.
 */
function callerId(state: unknown, runtime: AgentRuntime | null): string {
  const s = (state ?? {}) as { agent_id?: unknown };
  if (typeof s.agent_id === "string" && s.agent_id.length > 0) return s.agent_id;
  return runtime?.agentId ?? "";
}

/**
 * Map a runtime-thrown Error message starting with `ETASK_*` onto a
 * recoverable tool-result. Non-task errors re-throw as "recoverable"
 * tool-results with the original message.
 */
function toolError(tool: string, e: unknown): CoreToolResult {
  const msg = (e as Error).message ?? String(e);
  return {
    tool_name: tool,
    success: false,
    output: msg,
    error: msg,
    class: "recoverable",
  };
}

export function makeTaskCreateTool(deps: TaskToolDeps) {
  return async (
    args: Record<string, unknown>,
    state?: unknown,
  ): Promise<CoreToolResult> => {
    const runtime = deps.runtime();
    if (!runtime) {
      return toolError("TaskCreate", new Error("tasks: runtime not wired"));
    }
    const caller = callerId(state, runtime);
    try {
      const payload: Parameters<typeof runtime.taskCreate>[0] = {
        title: typeof args.title === "string" ? args.title : "",
      };
      if (typeof args.description === "string") payload.description = args.description;
      if (
        args.priority === "low" ||
        args.priority === "normal" ||
        args.priority === "high"
      ) {
        payload.priority = args.priority as TaskPriority;
      }
      if (Array.isArray(args.depends_on)) {
        payload.depends_on = (args.depends_on as unknown[]).filter(
          (v): v is string => typeof v === "string",
        );
      }
      if (typeof args.assignee_agent_id === "string") {
        payload.assignee_agent_id = args.assignee_agent_id;
      }
      if (typeof args.metadata === "object" && args.metadata !== null) {
        payload.metadata = args.metadata as Record<string, unknown>;
      }
      const result = await runtime.taskCreate(payload, caller);
      return {
        tool_name: "TaskCreate",
        success: true,
        output: formatTaskSummary(result.task, "created"),
        class: "ok",
        state_delta: {
          active_tasks: result.state_delta.active_tasks,
          task_counts: result.state_delta.task_counts,
        },
      };
    } catch (e) {
      return toolError("TaskCreate", e);
    }
  };
}

export function makeTaskUpdateTool(deps: TaskToolDeps) {
  return async (
    args: Record<string, unknown>,
    state?: unknown,
  ): Promise<CoreToolResult> => {
    const runtime = deps.runtime();
    if (!runtime) {
      return toolError("TaskUpdate", new Error("tasks: runtime not wired"));
    }
    const caller = callerId(state, runtime);
    const task_id = typeof args.task_id === "string" ? args.task_id : "";
    if (!task_id) {
      return toolError("TaskUpdate", new Error("ETASK_INVALID_ARG: task_id required"));
    }
    try {
      const payload: Parameters<typeof runtime.taskUpdate>[0] = { task_id };
      if (typeof args.status === "string") payload.status = args.status as TaskStatus;
      if (typeof args.title === "string") payload.title = args.title;
      if (typeof args.description === "string") payload.description = args.description;
      if (
        args.priority === "low" ||
        args.priority === "normal" ||
        args.priority === "high"
      ) {
        payload.priority = args.priority as TaskPriority;
      }
      if (typeof args.metadata_patch === "object" && args.metadata_patch !== null) {
        payload.metadata_patch = args.metadata_patch as Record<string, unknown>;
      }
      const result = await runtime.taskUpdate(payload, caller);
      return {
        tool_name: "TaskUpdate",
        success: true,
        output: formatTaskSummary(result.task, "updated"),
        class: "ok",
        state_delta: {
          active_tasks: result.state_delta.active_tasks,
          task_counts: result.state_delta.task_counts,
        },
      };
    } catch (e) {
      return toolError("TaskUpdate", e);
    }
  };
}

export function makeTaskListTool(deps: TaskToolDeps) {
  return async (
    args: Record<string, unknown>,
    state?: unknown,
  ): Promise<CoreToolResult> => {
    const runtime = deps.runtime();
    if (!runtime) {
      return toolError("TaskList", new Error("tasks: runtime not wired"));
    }
    const caller = callerId(state, runtime);
    try {
      const payload: Parameters<typeof runtime.taskList>[0] = {};
      if (typeof args.status === "string") payload.status = args.status as TaskStatus;
      if (Array.isArray(args.status)) {
        payload.status = (args.status as unknown[]).filter(
          (v): v is TaskStatus => typeof v === "string",
        );
      }
      if (typeof args.assignee_agent_id === "string") {
        payload.assignee_agent_id = args.assignee_agent_id;
      }
      if (args.scope === "mine" || args.scope === "all") payload.scope = args.scope;
      if (args.include_terminal === true) payload.include_terminal = true;
      const tasks = runtime.taskList(payload, caller);
      return {
        tool_name: "TaskList",
        success: true,
        output: JSON.stringify({ count: tasks.length, tasks }),
        class: "ok",
      };
    } catch (e) {
      return toolError("TaskList", e);
    }
  };
}

export function makeTaskGetTool(deps: TaskToolDeps) {
  return async (args: Record<string, unknown>): Promise<CoreToolResult> => {
    const runtime = deps.runtime();
    if (!runtime) {
      return toolError("TaskGet", new Error("tasks: runtime not wired"));
    }
    const task_id = typeof args.task_id === "string" ? args.task_id : "";
    if (!task_id) {
      return toolError("TaskGet", new Error("ETASK_INVALID_ARG: task_id required"));
    }
    const task = runtime.taskGet(task_id);
    if (!task) {
      return toolError("TaskGet", new Error(`ETASK_NOT_FOUND: ${task_id}`));
    }
    return {
      tool_name: "TaskGet",
      success: true,
      output: JSON.stringify(task),
      class: "ok",
    };
  };
}

export function makeTaskStopTool(deps: TaskToolDeps) {
  return async (
    args: Record<string, unknown>,
    state?: unknown,
  ): Promise<CoreToolResult> => {
    const runtime = deps.runtime();
    if (!runtime) {
      return toolError("TaskStop", new Error("tasks: runtime not wired"));
    }
    const caller = callerId(state, runtime);
    const task_id = typeof args.task_id === "string" ? args.task_id : "";
    if (!task_id) {
      return toolError("TaskStop", new Error("ETASK_INVALID_ARG: task_id required"));
    }
    try {
      const payload: Parameters<typeof runtime.taskStop>[0] = { task_id };
      if (typeof args.reason === "string") payload.reason = args.reason;
      const result = await runtime.taskStop(payload, caller);
      return {
        tool_name: "TaskStop",
        success: true,
        output: formatTaskSummary(result.task, "cancelled"),
        class: "ok",
        state_delta: {
          active_tasks: result.state_delta.active_tasks,
          task_counts: result.state_delta.task_counts,
        },
      };
    } catch (e) {
      return toolError("TaskStop", e);
    }
  };
}

function formatTaskSummary(task: TaskRecord, verb: string): string {
  const bits = [
    `Task ${verb}: ${task.task_id}`,
    `status=${task.status}`,
    `priority=${task.priority}`,
    `title=${JSON.stringify(task.title)}`,
    `assignee=${task.assignee_agent_id}`,
  ];
  if (task.depends_on.length > 0) {
    bits.push(`depends_on=${task.depends_on.join(",")}`);
  }
  return bits.join(" ");
}
