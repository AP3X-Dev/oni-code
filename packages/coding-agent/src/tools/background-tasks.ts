/**
 * S17 — Monitor + BackgroundBashList + BackgroundBashKill tools.
 *
 * Thin model-facing surface over the S04 background-bash registry. Caller
 * identity is pulled from `state.agent_id` for scope filtering (matches
 * TaskList/TaskStop conventions from S11).
 *
 * Monitor tool is cursor-based: callers pass the prior `next_cursor` on each
 * subsequent call to drain incremental output. `follow: true` blocks up to
 * `timeout_ms` waiting for new bytes or a task-state transition.
 */

import type { AgentRuntime } from "../runtime.js";
import type { BackgroundTask } from "./background-bash-registry.js";
import type { CoreToolResult } from "./read.js";

export type BackgroundTasksToolDeps = {
  runtime: () => AgentRuntime | null;
};

// ---------------------------------------------------------------------------
// Parameter schemas
// ---------------------------------------------------------------------------

export const MONITOR_PARAMETERS = {
  type: "object" as const,
  properties: {
    task_id: {
      type: "string",
      description: "ID of the background bash task to tail.",
    },
    cursor: {
      type: "integer",
      minimum: 0,
      description: "Byte offset into the task output to start reading from. Default 0.",
    },
    follow: {
      type: "boolean",
      description:
        "When true, block until new bytes arrive or the task transitions. Bounded by timeout_ms.",
    },
    timeout_ms: {
      type: "integer",
      minimum: 0,
      maximum: 30_000,
      description: "Max wait in ms when follow:true. Default 500, max 30000.",
    },
    max_bytes: {
      type: "integer",
      minimum: 1,
      description: "Single-call output cap. Default 65536 (64 KiB).",
    },
  },
  required: ["task_id"],
  additionalProperties: false,
};

export const BACKGROUND_BASH_LIST_PARAMETERS = {
  type: "object" as const,
  properties: {
    scope: {
      type: "string",
      enum: ["mine", "all"],
      description: "'mine' (default) filters to the caller's agent_id; 'all' returns every task.",
    },
    state: {
      type: "string",
      enum: ["running", "finished"],
      description: "Filter by task state.",
    },
  },
  additionalProperties: false,
};

export const BACKGROUND_BASH_KILL_PARAMETERS = {
  type: "object" as const,
  properties: {
    task_id: { type: "string" },
    signal: {
      type: "string",
      enum: ["SIGTERM", "SIGKILL"],
      description: "Signal to deliver. SIGTERM (default) uses the kill-ladder; SIGKILL skips grace.",
    },
  },
  required: ["task_id"],
  additionalProperties: false,
};

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function callerId(state: unknown, runtime: AgentRuntime | null): string {
  const s = (state ?? {}) as { agent_id?: unknown };
  if (typeof s.agent_id === "string" && s.agent_id.length > 0) return s.agent_id;
  return runtime?.agentId ?? "";
}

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

function summarizeTask(t: BackgroundTask): Record<string, unknown> {
  return {
    task_id: t.task_id,
    agent_id: t.agent_id,
    cmd: t.cmd,
    cwd: t.cwd,
    started_at: t.started_at,
    state: t.state,
    pid: t.pid ?? null,
    exit_code: t.exit_code,
    duration_ms: t.duration_ms,
    truncated: t.truncated,
  };
}

// ---------------------------------------------------------------------------
// Monitor
// ---------------------------------------------------------------------------

export function makeMonitorTool(deps: BackgroundTasksToolDeps) {
  return async (args: Record<string, unknown>): Promise<CoreToolResult> => {
    const runtime = deps.runtime();
    if (!runtime) return toolError("Monitor", new Error("monitor: runtime not wired"));
    const task_id = typeof args.task_id === "string" ? args.task_id : "";
    if (!task_id) {
      return toolError("Monitor", new Error("ETASK_INVALID_ARG: task_id required"));
    }
    const cursor =
      typeof args.cursor === "number" && Number.isFinite(args.cursor)
        ? Math.max(0, Math.floor(args.cursor))
        : 0;
    const follow = args.follow === true;
    const timeoutMs =
      typeof args.timeout_ms === "number" && Number.isFinite(args.timeout_ms)
        ? Math.max(0, Math.min(30_000, Math.floor(args.timeout_ms)))
        : 500;
    const maxBytes =
      typeof args.max_bytes === "number" && Number.isFinite(args.max_bytes)
        ? Math.max(1, Math.floor(args.max_bytes))
        : 64 * 1024;

    const snap = runtime.bashRegistry.get(task_id);
    if (!snap) {
      return toolError("Monitor", new Error(`ETASK_NOT_FOUND: ${task_id}`));
    }

    const readOnce = () =>
      runtime.bashRegistry.readTail(task_id, cursor, { max_bytes: maxBytes });

    let tail = await readOnce();
    if (!tail) {
      return toolError("Monitor", new Error(`ETASK_NOT_FOUND: ${task_id}`));
    }

    if (follow && tail.task_state === "running" && tail.next_cursor === cursor) {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const sleep = Math.min(50, Math.max(0, deadline - Date.now()));
        await new Promise((r) => setTimeout(r, sleep));
        const t = await readOnce();
        if (!t) break;
        if (t.next_cursor > cursor || t.task_state !== "running") {
          tail = t;
          break;
        }
      }
    }

    const task = runtime.bashRegistry.get(task_id);
    const payload = {
      task_id,
      agent_id: task?.agent_id ?? snap.agent_id,
      state: tail.task_state,
      output: tail.output,
      next_cursor: tail.next_cursor,
      seq: tail.seq,
      finished: tail.task_state !== "running",
      exit_code: task?.exit_code ?? null,
      exit_signal: task?.exit_signal ?? null,
      duration_ms: task?.duration_ms ?? null,
      truncated: task?.truncated ?? false,
    };
    return {
      tool_name: "Monitor",
      success: true,
      output: JSON.stringify(payload),
      class: "ok",
    };
  };
}

// ---------------------------------------------------------------------------
// BackgroundBashList
// ---------------------------------------------------------------------------

export function makeBackgroundBashListTool(deps: BackgroundTasksToolDeps) {
  return async (
    args: Record<string, unknown>,
    state?: unknown,
  ): Promise<CoreToolResult> => {
    const runtime = deps.runtime();
    if (!runtime) {
      return toolError("BackgroundBashList", new Error("background-bash: runtime not wired"));
    }
    const scope = args.scope === "all" ? "all" : "mine";
    const stateFilter =
      args.state === "running" || args.state === "finished" ? args.state : undefined;
    const caller = callerId(state, runtime);

    const filter: { agent_id?: string; state?: "running" | "finished" } = {};
    if (scope === "mine" && caller) filter.agent_id = caller;
    if (stateFilter) filter.state = stateFilter;
    const tasks = runtime.bashRegistry.list(filter).map(summarizeTask);
    return {
      tool_name: "BackgroundBashList",
      success: true,
      output: JSON.stringify({ tasks }),
      class: "ok",
    };
  };
}

// ---------------------------------------------------------------------------
// BackgroundBashKill
// ---------------------------------------------------------------------------

export function makeBackgroundBashKillTool(deps: BackgroundTasksToolDeps) {
  return async (args: Record<string, unknown>): Promise<CoreToolResult> => {
    const runtime = deps.runtime();
    if (!runtime) {
      return toolError("BackgroundBashKill", new Error("background-bash: runtime not wired"));
    }
    const task_id = typeof args.task_id === "string" ? args.task_id : "";
    if (!task_id) {
      return toolError(
        "BackgroundBashKill",
        new Error("ETASK_INVALID_ARG: task_id required"),
      );
    }
    const existing = runtime.bashRegistry.get(task_id);
    if (!existing) {
      return toolError("BackgroundBashKill", new Error(`ETASK_NOT_FOUND: ${task_id}`));
    }
    if (existing.state !== "running") {
      return toolError(
        "BackgroundBashKill",
        new Error(`ETASK_ALREADY_FINISHED: ${task_id}`),
      );
    }
    const opts: { signal?: "SIGTERM" | "SIGKILL" } = {};
    if (args.signal === "SIGTERM" || args.signal === "SIGKILL") {
      opts.signal = args.signal;
    }
    const result = await runtime.bashRegistry.kill(task_id, opts);
    if (!result.killed) {
      return toolError(
        "BackgroundBashKill",
        new Error(result.reason ?? "kill failed"),
      );
    }
    return {
      tool_name: "BackgroundBashKill",
      success: true,
      output: JSON.stringify({ task_id, killed: true }),
      class: "ok",
    };
  };
}
