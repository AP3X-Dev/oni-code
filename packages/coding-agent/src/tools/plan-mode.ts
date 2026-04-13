/**
 * S10 — EnterPlanMode / ExitPlanMode built-in tools. Thin wrappers over
 * `runtime.enterPlanMode()` / `runtime.exitPlanMode()` so the model can
 * trigger mode transitions through the normal tool loop.
 *
 * Both tools are read-side (never denied by plan mode itself). Registration
 * lives in `src/tools/index.ts`, gated on `settings.plan_mode.enabled`.
 */

import type { AgentRuntime } from "../runtime.js";
import type { CoreToolResult } from "./read.js";

export type PlanModeToolDeps = {
  /** Late-bound runtime accessor — tools register before runtime construction. */
  runtime: () => AgentRuntime | null;
};

export const ENTER_PLAN_MODE_PARAMETERS = {
  type: "object" as const,
  properties: {
    plan_description: {
      type: "string",
      description:
        "Optional free-text description of what the agent intends to plan. Stored on the plan_mode_start SessionEntry.",
    },
  },
  additionalProperties: false,
};

export const EXIT_PLAN_MODE_PARAMETERS = {
  type: "object" as const,
  properties: {
    approved: {
      type: "boolean",
      description:
        "true = plan approved; writes unlock and execution begins. false = plan abandoned; mode restored without anchor checkpoint.",
    },
    plan_summary: {
      type: "string",
      description: "Optional short summary of the plan or reason for abandoning.",
    },
  },
  required: ["approved"],
  additionalProperties: false,
};

export function makeEnterPlanModeTool(deps: PlanModeToolDeps) {
  return async (args: Record<string, unknown>): Promise<CoreToolResult> => {
    const runtime = deps.runtime();
    if (!runtime) {
      return {
        tool_name: "EnterPlanMode",
        success: false,
        output: "plan mode: runtime not wired",
        error: "plan mode: runtime not wired",
        class: "recoverable",
      };
    }
    const planDescription =
      typeof args.plan_description === "string" ? args.plan_description : undefined;
    try {
      const result = await runtime.enterPlanMode(
        planDescription !== undefined ? { plan_description: planDescription } : {},
      );
      const output = [
        `You are now in plan mode. Write tools are restricted to ${result.plan_file_path}.`,
        "",
        "Draft the plan by editing the plan file. When the plan is complete, call `ExitPlanMode` with `approved: true` to unlock writes and begin execution, or `approved: false` to abandon.",
        "",
        `plan_id: ${result.plan_id}`,
      ].join("\n");
      return {
        tool_name: "EnterPlanMode",
        success: true,
        output,
        class: "ok",
        state_delta: { plan_mode_active: true, active_plan_id: result.plan_id },
      };
    } catch (e) {
      const msg = (e as Error).message ?? String(e);
      return {
        tool_name: "EnterPlanMode",
        success: false,
        output: msg,
        error: msg,
        class: "recoverable",
      };
    }
  };
}

export function makeExitPlanModeTool(deps: PlanModeToolDeps) {
  return async (args: Record<string, unknown>): Promise<CoreToolResult> => {
    const runtime = deps.runtime();
    if (!runtime) {
      return {
        tool_name: "ExitPlanMode",
        success: false,
        output: "plan mode: runtime not wired",
        error: "plan mode: runtime not wired",
        class: "recoverable",
      };
    }
    const approved = args.approved === true;
    const planSummary =
      typeof args.plan_summary === "string" ? args.plan_summary : undefined;
    try {
      const res = await runtime.exitPlanMode({
        approved,
        ...(planSummary !== undefined ? { plan_summary: planSummary } : {}),
      });
      const output = approved
        ? `Plan approved. Mode restored to ${res.new_mode}. Execution begins. To rollback this plan, call rollback_plan RPC.`
        : `Plan abandoned. Mode restored to ${res.new_mode}.`;
      return {
        tool_name: "ExitPlanMode",
        success: true,
        output,
        class: "ok",
        state_delta: { plan_mode_active: false, active_plan_id: null },
      };
    } catch (e) {
      const msg = (e as Error).message ?? String(e);
      return {
        tool_name: "ExitPlanMode",
        success: false,
        output: msg,
        error: msg,
        class: "recoverable",
      };
    }
  };
}
