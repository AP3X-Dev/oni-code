/**
 * S12-minimal + S12-extended — subagent built-in tools. Thin async wrappers
 * over `runtime.spawnSubagent` / `abortSubagent` / `sendMessageToSubagent` /
 * `listSubagents` / `pruneSubagent`. All registered behind
 * `settings.subagent.enabled` (default true). `WaitSubagent` + `GetSubagent`
 * remain RPC-only (no tool) per PRP.
 */

import type { AgentRuntime } from "../runtime.js";
import type {
  SpawnSubagentArgs,
  SubagentExecutionMode,
  PermissionMode,
  Rule,
} from "../types.js";
import type { CoreToolResult } from "./read.js";

export type SubagentToolDeps = {
  /** Late-bound runtime accessor — tools register before runtime construction. */
  runtime: () => AgentRuntime | null;
};

// ---------------------------------------------------------------------------
// JSON-schema parameters
// ---------------------------------------------------------------------------

export const SPAWN_SUBAGENT_PARAMETERS = {
  type: "object" as const,
  properties: {
    prompt: {
      type: "string",
      description: "Initial user-level message the subagent receives on turn 1.",
    },
    agent_role: {
      type: "string",
      enum: ["subagent", "coordinator"],
      description: 'Defaults to "subagent".',
    },
    system_prompt: {
      type: "string",
      description: "Override the subagent's system prompt. Parent's system prompt + subagent banner when omitted.",
    },
    model: { type: "string" },
    tool_allowlist: {
      type: "array",
      items: { type: "string" },
      description:
        "Tools available to the subagent. Must be a subset of the parent's live tools. Defaults to parent set minus settings.subagent.strip_tools_by_default.",
    },
    permission_mode: {
      type: "string",
      enum: ["allow", "auto", "interactive", "plan", "deny"],
      description:
        "Narrowing only. allow < auto < interactive < plan < deny. Widening parent returns EPERMISSION_ESCALATION.",
    },
    permission_rules_patch: {
      type: "array",
      items: { type: "object", additionalProperties: true },
      description: "Extra permission rules installed at 'spawn' source precedence.",
    },
    execution_mode: {
      type: "string",
      enum: ["sync", "async", "worktree"],
      description:
        'Sync blocks the parent turn (racing auto_background_after_ms); async returns immediately; worktree additionally creates a detached `git worktree` at worktree_path and binds the subagent cwd to it.',
    },
    worktree_path: {
      type: "string",
      description: "Required when execution_mode is 'worktree'. Relative to parent cwd.",
    },
    auto_background_after_ms: {
      type: ["integer", "null"],
      description:
        "Sync-mode auto-background timer in ms. null disables. Defaults to settings.subagent.default_auto_background_ms.",
    },
    timeout_ms: { type: "integer", minimum: 1 },
    metadata: { type: "object", additionalProperties: true },
    task_id: { type: "string" },
  },
  required: ["prompt"],
  additionalProperties: false,
};

export const ABORT_SUBAGENT_PARAMETERS = {
  type: "object" as const,
  properties: {
    subagent_id: { type: "string" },
    reason: { type: "string" },
  },
  required: ["subagent_id"],
  additionalProperties: false,
};

export const SEND_MESSAGE_PARAMETERS = {
  type: "object" as const,
  properties: {
    subagent_id: { type: "string" },
    message: { type: "string", description: "User-level follow-up text enqueued into the subagent's S09 queue." },
    wait: {
      type: "boolean",
      description: "When true, blocks the parent until the subagent's next turn_end or timeout.",
    },
    timeout_ms: { type: "integer", minimum: 1 },
  },
  required: ["subagent_id", "message"],
  additionalProperties: false,
};

export const LIST_SUBAGENTS_PARAMETERS = {
  type: "object" as const,
  properties: {
    scope: {
      type: "string",
      enum: ["direct", "lineage"],
      description:
        'Defaults to "direct" (in-memory map scan). "lineage" walks the SessionStore CTE for full descendants.',
    },
  },
  additionalProperties: false,
};

export const PRUNE_SUBAGENT_PARAMETERS = {
  type: "object" as const,
  properties: {
    subagent_id: { type: "string" },
    remove_worktree: {
      type: "boolean",
      description:
        "When true, also runs `git worktree remove --force` on the handle's worktree_path (worktree-mode spawns only). No-op otherwise.",
    },
  },
  required: ["subagent_id"],
  additionalProperties: false,
};

// ---------------------------------------------------------------------------
// Tool handler factories
// ---------------------------------------------------------------------------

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

function parseSpawnArgs(raw: Record<string, unknown>): SpawnSubagentArgs {
  const out: SpawnSubagentArgs = {
    prompt: typeof raw.prompt === "string" ? raw.prompt : "",
  };
  if (raw.agent_role === "subagent" || raw.agent_role === "coordinator") {
    out.agent_role = raw.agent_role;
  }
  if (typeof raw.system_prompt === "string") out.system_prompt = raw.system_prompt;
  if (typeof raw.model === "string") out.model = raw.model;
  if (Array.isArray(raw.tool_allowlist)) {
    out.tool_allowlist = (raw.tool_allowlist as unknown[]).filter(
      (v): v is string => typeof v === "string",
    );
  }
  if (
    raw.permission_mode === "allow" ||
    raw.permission_mode === "auto" ||
    raw.permission_mode === "interactive" ||
    raw.permission_mode === "plan" ||
    raw.permission_mode === "deny"
  ) {
    out.permission_mode = raw.permission_mode as PermissionMode;
  }
  if (Array.isArray(raw.permission_rules_patch)) {
    out.permission_rules_patch = raw.permission_rules_patch as Rule[];
  }
  if (
    raw.execution_mode === "sync" ||
    raw.execution_mode === "async" ||
    raw.execution_mode === "worktree"
  ) {
    out.execution_mode = raw.execution_mode as SubagentExecutionMode;
  }
  if (typeof raw.timeout_ms === "number") out.timeout_ms = raw.timeout_ms;
  if (typeof raw.worktree_path === "string") out.worktree_path = raw.worktree_path;
  if (raw.auto_background_after_ms === null) {
    out.auto_background_after_ms = null;
  } else if (typeof raw.auto_background_after_ms === "number") {
    out.auto_background_after_ms = raw.auto_background_after_ms;
  }
  if (typeof raw.metadata === "object" && raw.metadata !== null) {
    out.metadata = raw.metadata as Record<string, unknown>;
  }
  if (typeof raw.task_id === "string") out.task_id = raw.task_id;
  return out;
}

export function makeSpawnSubagentTool(deps: SubagentToolDeps) {
  return async (args: Record<string, unknown>): Promise<CoreToolResult> => {
    const runtime = deps.runtime();
    if (!runtime) {
      return toolError("SpawnSubagent", new Error("subagent: runtime not wired"));
    }
    try {
      const parsed = parseSpawnArgs(args);
      if (!parsed.prompt) {
        return toolError(
          "SpawnSubagent",
          new Error("EINVALID_ARG: prompt is required"),
        );
      }
      const result = await runtime.spawnSubagent(parsed);
      const lines: string[] = [
        `Subagent ${result.subagent_id} (thread ${result.subagent_thread_id}) finished with status ${result.status}.`,
      ];
      if (result.halt_reason) lines.push(`halt_reason: ${result.halt_reason}`);
      if (result.summary) {
        lines.push("", "summary:", result.summary);
      }
      return {
        tool_name: "SpawnSubagent",
        success: result.status === "completed",
        output: lines.join("\n"),
        class: result.status === "completed" ? "ok" : "recoverable",
      };
    } catch (e) {
      return toolError("SpawnSubagent", e);
    }
  };
}

export function makeSendMessageTool(deps: SubagentToolDeps) {
  return async (args: Record<string, unknown>): Promise<CoreToolResult> => {
    const runtime = deps.runtime();
    if (!runtime) {
      return toolError("SendMessage", new Error("subagent: runtime not wired"));
    }
    const subagent_id = typeof args.subagent_id === "string" ? args.subagent_id : "";
    const message = typeof args.message === "string" ? args.message : "";
    if (!subagent_id) {
      return toolError("SendMessage", new Error("EINVALID_ARG: subagent_id is required"));
    }
    if (!message) {
      return toolError("SendMessage", new Error("EINVALID_ARG: message is required"));
    }
    const wait = args.wait === true;
    const timeout_ms = typeof args.timeout_ms === "number" ? args.timeout_ms : undefined;
    try {
      const payload: {
        subagent_id: string;
        message: string;
        wait?: boolean;
        timeout_ms?: number;
      } = { subagent_id, message };
      if (wait) payload.wait = true;
      if (timeout_ms !== undefined) payload.timeout_ms = timeout_ms;
      const r = await runtime.sendMessageToSubagent(payload);
      const out = `Message sent to ${r.subagent_id}${r.enqueued_item_id ? ` (item ${r.enqueued_item_id})` : ""}${r.waited ? (r.timed_out ? " — wait timed out" : " — subagent turn complete") : ""}.`;
      return {
        tool_name: "SendMessage",
        success: true,
        output: out,
        class: "ok",
      };
    } catch (e) {
      return toolError("SendMessage", e);
    }
  };
}

export function makeListSubagentsTool(deps: SubagentToolDeps) {
  return async (args: Record<string, unknown>): Promise<CoreToolResult> => {
    const runtime = deps.runtime();
    if (!runtime) {
      return toolError("ListSubagents", new Error("subagent: runtime not wired"));
    }
    const scope = args.scope === "lineage" ? "lineage" : "direct";
    try {
      const list = runtime.listSubagents({ scope });
      if (list.length === 0) {
        return {
          tool_name: "ListSubagents",
          success: true,
          output: `No subagents (scope: ${scope}).`,
          class: "ok",
        };
      }
      const lines = list.map(
        (h) =>
          `- ${h.subagent_id} (thread ${h.subagent_thread_id}) — status ${h.status}${h.halt_reason ? ` (${h.halt_reason})` : ""}, started ${h.started_at}`,
      );
      return {
        tool_name: "ListSubagents",
        success: true,
        output: `Subagents (scope: ${scope}):\n${lines.join("\n")}`,
        class: "ok",
      };
    } catch (e) {
      return toolError("ListSubagents", e);
    }
  };
}

export function makePruneSubagentTool(deps: SubagentToolDeps) {
  return async (args: Record<string, unknown>): Promise<CoreToolResult> => {
    const runtime = deps.runtime();
    if (!runtime) {
      return toolError("PruneSubagent", new Error("subagent: runtime not wired"));
    }
    const subagent_id = typeof args.subagent_id === "string" ? args.subagent_id : "";
    if (!subagent_id) {
      return toolError("PruneSubagent", new Error("EINVALID_ARG: subagent_id is required"));
    }
    const remove_worktree = args.remove_worktree === true;
    try {
      const r = await runtime.pruneSubagent({
        subagent_id,
        ...(remove_worktree ? { remove_worktree: true } : {}),
      });
      return {
        tool_name: "PruneSubagent",
        success: r.pruned,
        output: `Pruned ${r.subagent_id}.`,
        class: "ok",
      };
    } catch (e) {
      return toolError("PruneSubagent", e);
    }
  };
}

export function makeAbortSubagentTool(deps: SubagentToolDeps) {
  return async (args: Record<string, unknown>): Promise<CoreToolResult> => {
    const runtime = deps.runtime();
    if (!runtime) {
      return toolError("AbortSubagent", new Error("subagent: runtime not wired"));
    }
    const subagent_id = typeof args.subagent_id === "string" ? args.subagent_id : "";
    if (!subagent_id) {
      return toolError(
        "AbortSubagent",
        new Error("EINVALID_ARG: subagent_id is required"),
      );
    }
    const reason = typeof args.reason === "string" ? args.reason : undefined;
    try {
      const ack = await runtime.abortSubagent(subagent_id, reason);
      if (!ack) {
        return toolError(
          "AbortSubagent",
          new Error(`ESUBAGENT_NOT_FOUND: no direct subagent with id ${subagent_id}`),
        );
      }
      return {
        tool_name: "AbortSubagent",
        success: true,
        output: `Aborted subagent ${subagent_id}${reason ? ` (${reason})` : ""}.`,
        class: "ok",
      };
    } catch (e) {
      return toolError("AbortSubagent", e);
    }
  };
}
