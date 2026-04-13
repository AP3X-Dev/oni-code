/**
 * S14 — `StartCoordinator` built-in tool. Thin async wrapper over
 * `runtime.startCoordinator`. Shape validation + runtime dispatch; all
 * deep validation (profile existence, nested-coordinator rejection,
 * permission escalation, empty worker list) happens inside
 * `runtime.startCoordinator` and its errors surface as tool errors.
 */

import type { AgentRuntime } from "../runtime.js";
import type {
  CoordinatorArgs,
  CoordinatorWorkerSpec,
  Rule,
} from "../types.js";
import type { CoreToolResult } from "./read.js";

export type StartCoordinatorToolDeps = {
  /** Late-bound runtime accessor — tools register before runtime construction. */
  runtime: () => AgentRuntime | null;
};

export const START_COORDINATOR_PARAMETERS = {
  type: "object" as const,
  properties: {
    brief: {
      type: "string",
      description:
        "Shared system-prompt suffix appended to every worker; anchors workers to the coordinator's intent.",
    },
    workers: {
      type: "array",
      items: {
        type: "object",
        properties: {
          profile: { type: "string", description: "Profile key into settings.coordinator.worker_profiles" },
          prompt: { type: "string" },
          name: { type: "string" },
          auto_background_after_ms: { type: "integer", minimum: 0 },
          worktree_path: { type: "string" },
          metadata: { type: "object", additionalProperties: true },
          tool_allowlist: { type: "array", items: { type: "string" } },
          permission_rules_patch: {
            type: "array",
            items: { type: "object", additionalProperties: true },
          },
          model: { type: "string" },
        },
        required: ["profile", "prompt"],
        additionalProperties: false,
      },
      description: "At least one worker. Each references a profile and supplies a prompt.",
    },
    topology: { type: "string", enum: ["fan_out", "sequential"] },
    continue_on_error: { type: "boolean", description: "sequential only." },
    scratchpad_init: {
      type: "object",
      additionalProperties: { type: "string" },
      description: "Seed scratchpad before workers spawn.",
    },
    coordinator_timeout_ms: { type: "integer", minimum: 1 },
    coordinator_id: { type: "string" },
  },
  required: ["brief", "workers"],
  additionalProperties: false,
};

function toolError(e: unknown): CoreToolResult {
  const msg = (e as Error).message ?? String(e);
  return {
    tool_name: "StartCoordinator",
    success: false,
    output: msg,
    error: msg,
    class: "recoverable",
  };
}

function parseWorker(raw: Record<string, unknown>): CoordinatorWorkerSpec {
  const profile = typeof raw.profile === "string" ? raw.profile : "";
  const prompt = typeof raw.prompt === "string" ? raw.prompt : "";
  const out: CoordinatorWorkerSpec = { profile, prompt };
  if (typeof raw.name === "string") out.name = raw.name;
  if (typeof raw.auto_background_after_ms === "number") {
    out.auto_background_after_ms = raw.auto_background_after_ms;
  }
  if (typeof raw.worktree_path === "string") out.worktree_path = raw.worktree_path;
  if (typeof raw.metadata === "object" && raw.metadata !== null) {
    out.metadata = raw.metadata as Record<string, unknown>;
  }
  if (Array.isArray(raw.tool_allowlist)) {
    out.tool_allowlist = (raw.tool_allowlist as unknown[]).filter(
      (v): v is string => typeof v === "string",
    );
  }
  if (Array.isArray(raw.permission_rules_patch)) {
    out.permission_rules_patch = raw.permission_rules_patch as Rule[];
  }
  if (typeof raw.model === "string") out.model = raw.model;
  return out;
}

function parseArgs(raw: Record<string, unknown>): CoordinatorArgs {
  if (typeof raw.brief !== "string" || raw.brief.length === 0) {
    throw new Error('EINVALID_ARG: "brief" is required');
  }
  if (!Array.isArray(raw.workers)) {
    throw new Error('EINVALID_ARG: "workers" must be an array');
  }
  const workers = (raw.workers as Record<string, unknown>[]).map(parseWorker);
  for (let i = 0; i < workers.length; i++) {
    const w = workers[i];
    if (!w || !w.profile) {
      throw new Error(`EINVALID_ARG: workers[${i}].profile is required`);
    }
    if (!w.prompt) {
      throw new Error(`EINVALID_ARG: workers[${i}].prompt is required`);
    }
  }
  const out: CoordinatorArgs = { brief: raw.brief, workers };
  if (raw.topology === "fan_out" || raw.topology === "sequential") {
    out.topology = raw.topology;
  }
  if (typeof raw.continue_on_error === "boolean") out.continue_on_error = raw.continue_on_error;
  if (typeof raw.scratchpad_init === "object" && raw.scratchpad_init !== null) {
    const init: Record<string, string> = {};
    for (const [k, v] of Object.entries(raw.scratchpad_init as Record<string, unknown>)) {
      if (typeof v === "string") init[k] = v;
    }
    out.scratchpad_init = init;
  }
  if (typeof raw.coordinator_timeout_ms === "number") {
    out.coordinator_timeout_ms = raw.coordinator_timeout_ms;
  }
  if (typeof raw.coordinator_id === "string") out.coordinator_id = raw.coordinator_id;
  return out;
}

export function makeStartCoordinatorTool(deps: StartCoordinatorToolDeps) {
  return async (args: Record<string, unknown>): Promise<CoreToolResult> => {
    const runtime = deps.runtime();
    if (!runtime) {
      return toolError(new Error("startCoordinator: runtime not wired"));
    }
    let parsed: CoordinatorArgs;
    try {
      parsed = parseArgs(args);
    } catch (e) {
      return toolError(e);
    }
    try {
      const result = await runtime.startCoordinator(parsed);
      const lines: string[] = [
        `Coordinator ${result.coordinator_id} finished with status ${result.status} in ${result.duration_ms}ms.`,
        `Workers: ${result.workers.length}.`,
      ];
      const statusCounts: Record<string, number> = {};
      for (const w of result.workers) {
        statusCounts[w.status] = (statusCounts[w.status] ?? 0) + 1;
      }
      lines.push(
        `Status breakdown: ${Object.entries(statusCounts)
          .map(([k, v]) => `${k}=${v}`)
          .join(", ")}.`,
      );
      return {
        tool_name: "StartCoordinator",
        success: result.status === "completed",
        output: lines.join("\n"),
        class: result.status === "completed" ? "ok" : "recoverable",
      };
    } catch (e) {
      return toolError(e);
    }
  };
}
