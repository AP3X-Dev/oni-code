/**
 * S11 — opt-in bridge: on approved ExitPlanMode, parse the plan file's
 * `## Steps` section and create one task per step. Default off; users
 * opt in via `settings.tasks.auto_complete_on_plan_execute`.
 *
 * Parser is best-effort markdown. Malformed or missing sections simply
 * return an empty list — bridge never throws out to `exitPlanMode`.
 */

import { readPlanFile } from "../plan-mode/plan-file.js";
import type { TaskRecord } from "../types.js";

/**
 * Minimal interface of the runtime surface the bridge needs. Typed locally
 * to avoid an import cycle (runtime imports the bridge; this type avoids
 * round-tripping through `AgentRuntime`).
 */
export interface PlanBridgeRuntime {
  taskCreate(
    args: {
      title: string;
      assignee_agent_id?: string;
      description?: string;
      priority?: "low" | "normal" | "high";
    },
    callerAgentId: string,
  ): Promise<{ task: TaskRecord; counts: unknown }>;
}

/** Cap on steps extracted from a plan — defensive against runaway lists. */
const MAX_STEPS = 50;

/**
 * S11 — parse the ordered list under the `## Steps` section of a plan body.
 * Returns trimmed step text in list order. Empty when the section is absent.
 */
export function parsePlanSteps(planBody: string): string[] {
  // Split on leading `##` headings (preserving them so we can match by title).
  const sections = planBody.split(/\n(?=## )/);
  for (const section of sections) {
    // Match a heading line starting with "## Steps" (case-insensitive).
    const headerMatch = section.match(/^##\s+Steps\b/i);
    if (!headerMatch) continue;
    const body = section.slice(headerMatch[0].length).trim();
    const out: string[] = [];
    for (const rawLine of body.split(/\r?\n/)) {
      const match = rawLine.match(/^\s*\d+\.\s+(.+)$/);
      if (!match || typeof match[1] !== "string") {
        // Stop at first non-numbered line after we've collected at least one
        // (lets sub-sections terminate the list). Skip blank leading lines.
        if (out.length > 0 && rawLine.trim().length === 0) continue;
        if (out.length > 0) break;
        continue;
      }
      const text = match[1].trim();
      if (text.length === 0) continue;
      out.push(text);
      if (out.length >= MAX_STEPS) break;
    }
    return out;
  }
  return [];
}

/**
 * S11 — bridge: read the plan file, parse steps, create one task per step
 * via the runtime. Returns created tasks + per-step errors (never throws).
 */
export async function createTasksFromPlanSteps(opts: {
  runtime: PlanBridgeRuntime;
  planFilePath: string;
  callerAgentId: string;
}): Promise<{
  created: TaskRecord[];
  errors: Array<{ step: string; error: string }>;
}> {
  const result: {
    created: TaskRecord[];
    errors: Array<{ step: string; error: string }>;
  } = { created: [], errors: [] };
  let parsed;
  try {
    parsed = await readPlanFile(opts.planFilePath);
  } catch (e) {
    result.errors.push({ step: "<read_plan>", error: (e as Error).message });
    return result;
  }
  if (!parsed) return result;
  const steps = parsePlanSteps(parsed.body);
  for (const step of steps) {
    try {
      const out = await opts.runtime.taskCreate(
        { title: step, assignee_agent_id: opts.callerAgentId },
        opts.callerAgentId,
      );
      result.created.push(out.task);
    } catch (e) {
      result.errors.push({ step, error: (e as Error).message });
    }
  }
  return result;
}
