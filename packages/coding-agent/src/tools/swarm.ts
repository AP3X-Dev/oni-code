/**
 * S13 — `Swarm` built-in tool. Thin async wrapper over `runtime.runSwarm`.
 * Validates `topology`, task count, and rejects nested swarm by default
 * (`settings.swarm.allow_nested === false`).
 */

import type { AgentRuntime } from "../runtime.js";
import type {
  SwarmArgs,
  SwarmTaskSpec,
  SwarmTopology,
  PermissionMode,
  Rule,
  SubagentExecutionMode,
} from "../types.js";
import type { CoreToolResult } from "./read.js";

export type SwarmToolDeps = {
  /** Late-bound runtime accessor — tools register before runtime construction. */
  runtime: () => AgentRuntime | null;
  /** Late-bound settings accessor; checked for `swarm.allow_nested`. */
  getSettings: () => import("../types.js").Settings;
};

export const SWARM_PARAMETERS = {
  type: "object" as const,
  properties: {
    topology: {
      type: "string",
      enum: ["fan_out", "sequential", "race", "debate"],
      description:
        "Orchestration kind. fan_out: spawn N async, await all. sequential: chain N with summary handoff. race: first completed wins, losers cancelled. debate: spawn N contenders + judge synthesis.",
    },
    tasks: {
      type: "array",
      items: {
        type: "object",
        properties: {
          prompt: { type: "string" },
          agent_role: { type: "string", enum: ["subagent", "coordinator"] },
          tool_allowlist: { type: "array", items: { type: "string" } },
          permission_mode: {
            type: "string",
            enum: ["allow", "auto", "interactive", "plan", "deny"],
          },
          permission_rules_patch: {
            type: "array",
            items: { type: "object", additionalProperties: true },
          },
          system_prompt: { type: "string" },
          model: { type: "string" },
          metadata: { type: "object", additionalProperties: true },
          timeout_ms: { type: "integer", minimum: 1 },
          worktree_path: { type: "string" },
          execution_mode: { type: "string", enum: ["sync", "async", "worktree"] },
        },
        required: ["prompt"],
        additionalProperties: false,
      },
      description:
        "Per-task spec. fan_out/race/debate require ≥2; sequential requires ≥1.",
    },
    continue_on_error: {
      type: "boolean",
      description: "sequential only: when true, a non-completed task does NOT halt the chain.",
    },
    judge: {
      type: "object",
      description: "debate only: judge subagent spec; prompt_template substitutes {N} and {ANSWERS}.",
      additionalProperties: true,
    },
    swarm_timeout_ms: { type: "integer", minimum: 1 },
    swarm_id: { type: "string" },
  },
  required: ["topology", "tasks"],
  additionalProperties: false,
};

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

function parseTask(raw: Record<string, unknown>): SwarmTaskSpec {
  const out: SwarmTaskSpec = {
    prompt: typeof raw.prompt === "string" ? raw.prompt : "",
  };
  if (raw.agent_role === "subagent" || raw.agent_role === "coordinator") {
    out.agent_role = raw.agent_role;
  }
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
  if (typeof raw.system_prompt === "string") out.system_prompt = raw.system_prompt;
  if (typeof raw.model === "string") out.model = raw.model;
  if (typeof raw.metadata === "object" && raw.metadata !== null) {
    out.metadata = raw.metadata as Record<string, unknown>;
  }
  if (typeof raw.timeout_ms === "number") out.timeout_ms = raw.timeout_ms;
  if (typeof raw.worktree_path === "string") out.worktree_path = raw.worktree_path;
  if (
    raw.execution_mode === "sync" ||
    raw.execution_mode === "async" ||
    raw.execution_mode === "worktree"
  ) {
    out.execution_mode = raw.execution_mode as SubagentExecutionMode;
  }
  return out;
}

function parseSwarmArgs(raw: Record<string, unknown>): SwarmArgs {
  const topology = raw.topology;
  if (
    topology !== "fan_out" &&
    topology !== "sequential" &&
    topology !== "race" &&
    topology !== "debate"
  ) {
    throw new Error(`EINVALID_ARG: unknown topology "${String(topology)}"`);
  }
  if (!Array.isArray(raw.tasks)) {
    throw new Error('EINVALID_ARG: "tasks" must be an array');
  }
  const tasks = (raw.tasks as Record<string, unknown>[]).map(parseTask);
  for (let i = 0; i < tasks.length; i++) {
    if (!tasks[i]!.prompt) {
      throw new Error(`EINVALID_ARG: tasks[${i}].prompt is required`);
    }
  }
  const out: SwarmArgs = {
    topology: topology as SwarmTopology,
    tasks,
  };
  if (typeof raw.continue_on_error === "boolean") out.continue_on_error = raw.continue_on_error;
  if (typeof raw.judge === "object" && raw.judge !== null) {
    out.judge = raw.judge as SwarmArgs["judge"];
  }
  if (typeof raw.swarm_timeout_ms === "number") out.swarm_timeout_ms = raw.swarm_timeout_ms;
  if (typeof raw.swarm_id === "string") out.swarm_id = raw.swarm_id;
  return out;
}

export function makeSwarmTool(deps: SwarmToolDeps) {
  return async (args: Record<string, unknown>): Promise<CoreToolResult> => {
    const runtime = deps.runtime();
    if (!runtime) {
      return toolError("Swarm", new Error("swarm: runtime not wired"));
    }
    let parsed: SwarmArgs;
    try {
      parsed = parseSwarmArgs(args);
    } catch (e) {
      return toolError("Swarm", e);
    }
    // Reject nested swarm before runSwarm — keeps tool-level error code stable.
    const allowNested = deps.getSettings().swarm?.allow_nested === true;
    if (!allowNested) {
      for (let i = 0; i < parsed.tasks.length; i++) {
        const al = parsed.tasks[i]!.tool_allowlist;
        if (Array.isArray(al) && al.includes("Swarm")) {
          return toolError(
            "Swarm",
            new Error(
              `ESWARM_NESTED_FORBIDDEN: tasks[${i}].tool_allowlist includes "Swarm" but settings.swarm.allow_nested is false`,
            ),
          );
        }
      }
    }
    try {
      const result = await runtime.runSwarm(parsed);
      const lines: string[] = [
        `Swarm ${result.swarm_id} (${result.topology}) finished with status ${result.status} in ${result.duration_ms}ms.`,
        `Tasks: ${result.tasks.length}.`,
      ];
      if (result.winner_index !== undefined) {
        lines.push(`Winner index: ${result.winner_index}.`);
      }
      if (result.final_summary) {
        lines.push("", "final_summary:", result.final_summary);
      }
      return {
        tool_name: "Swarm",
        success: result.status === "completed",
        output: lines.join("\n"),
        class: result.status === "completed" ? "ok" : "recoverable",
      };
    } catch (e) {
      return toolError("Swarm", e);
    }
  };
}
