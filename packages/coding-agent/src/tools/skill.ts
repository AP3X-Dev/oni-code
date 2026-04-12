/**
 * S07 — `Skill` tool. Dispatches an active skill by name, performs argument
 * substitution on the body, and returns the rendered markdown as the tool
 * result. The model sees it as text and follows the instructions directly.
 *
 * Error taxonomy:
 *   - `ESKILL_NOT_FOUND`      — no skill with that name in the registry
 *   - `ESKILL_ROLE_DENIED`    — `allowedRoles` excludes the current agent role
 *   - `ESKILL_MISSING_ARG`    — at least one required argument is missing
 *   - `ESKILL_DEPTH_EXCEEDED` — recursion depth hit
 *     `settings.skill_settings.max_invocation_depth`
 *
 * Events:
 *   - `skill_invoked {name, agent_id, args}` on success
 *   - `skill_tool_scope_applied {name, agent_id, allowedTools}` when
 *     frontmatter declares `allowedTools` (advisory in S07 — S12 enforces
 *     via subagent-scoped tool host).
 *
 * State:
 *   - Emits `state_delta: {skill_depth: depth+1}` on success so nested
 *     Skill calls within the same turn count correctly.
 */

import type { CoreToolResult } from "./read.js";
import type { SkillRegistry } from "../skills/registry.js";
import { substituteArguments } from "../skills/substitute.js";

export interface SkillToolDeps {
  registry: SkillRegistry;
  /** Live settings (read at dispatch to respect hot changes to max depth). */
  getSettings: () => {
    skill_settings?: {
      max_invocation_depth?: number;
    };
  };
  /** Direct emit for skill_invoked / skill_tool_scope_applied. */
  emitDirect: (event: string, payload: Record<string, unknown>) => void;
}

export const SKILL_TOOL_NAME = "Skill";

export const SKILL_TOOL_PARAMETERS = {
  type: "object",
  properties: {
    name: {
      type: "string",
      description: "The name of the skill to invoke (see list_skills RPC or the system prompt Skills section)",
    },
    args: {
      type: "object",
      description:
        "Arguments for the skill. Keys match the skill's declared argument names; values are strings. Required args must be present; defaults are used for optional args when omitted.",
      additionalProperties: { type: "string" },
    },
  },
  required: ["name"],
  additionalProperties: false,
} as const;

export const SKILL_TOOL_DESCRIPTION =
  "Invoke an available skill by name. Returns the skill's substituted instruction body as the tool output; follow the instructions it contains.";

type SkillToolArgs = {
  name?: unknown;
  args?: unknown;
};

function asStringRecord(v: unknown): Record<string, string> | undefined {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "object") return undefined;
  const out: Record<string, string> = {};
  for (const [k, vv] of Object.entries(v as Record<string, unknown>)) {
    if (typeof vv === "string") out[k] = vv;
    else out[k] = String(vv);
  }
  return out;
}

/**
 * Factory: produces a handler compatible with `registry.register(name,
 * handler, opts)`. State shape is read defensively (agent_id, agent_role,
 * skill_depth) because the tool-executor calls handlers with a broad
 * state snapshot.
 */
export function makeSkillTool(deps: SkillToolDeps): {
  name: string;
  description: string;
  parameters: typeof SKILL_TOOL_PARAMETERS;
  handler: (args: unknown, state?: unknown) => Promise<CoreToolResult>;
} {
  const handler = async (argsIn: unknown, stateIn?: unknown): Promise<CoreToolResult> => {
    const args = (argsIn ?? {}) as SkillToolArgs;
    const state = (stateIn ?? {}) as {
      agent_id?: unknown;
      agent_role?: unknown;
      skill_depth?: unknown;
    };

    const name = typeof args.name === "string" ? args.name : "";
    const providedArgs = asStringRecord(args.args);
    const agentId = typeof state.agent_id === "string" ? state.agent_id : "";
    const agentRole =
      state.agent_role === "root" ||
      state.agent_role === "subagent" ||
      state.agent_role === "coordinator"
        ? state.agent_role
        : "root";
    const depth =
      typeof state.skill_depth === "number" && state.skill_depth >= 0
        ? state.skill_depth
        : 0;

    if (!name) {
      return {
        tool_name: SKILL_TOOL_NAME,
        success: false,
        output: "ESKILL_NOT_FOUND: missing skill name",
        error: "ESKILL_NOT_FOUND",
        class: "recoverable",
      };
    }

    const skill = deps.registry.get(name);
    if (!skill) {
      return {
        tool_name: SKILL_TOOL_NAME,
        success: false,
        output: `ESKILL_NOT_FOUND: ${name}`,
        error: "ESKILL_NOT_FOUND",
        class: "recoverable",
      };
    }

    // Role gate.
    const allowedRoles = skill.frontmatter.allowedRoles;
    if (allowedRoles && allowedRoles.length > 0 && !allowedRoles.includes(agentRole)) {
      return {
        tool_name: SKILL_TOOL_NAME,
        success: false,
        output: `ESKILL_ROLE_DENIED: skill "${name}" not available for role ${agentRole}`,
        error: "ESKILL_ROLE_DENIED",
        class: "recoverable",
      };
    }

    // Depth gate (policy_blocked — halts the turn in tool-executor policy).
    const settings = deps.getSettings();
    const maxDepth = settings.skill_settings?.max_invocation_depth ?? 5;
    if (depth >= maxDepth) {
      return {
        tool_name: SKILL_TOOL_NAME,
        success: false,
        output: `ESKILL_DEPTH_EXCEEDED: depth=${depth} max=${maxDepth}`,
        error: "ESKILL_DEPTH_EXCEEDED",
        class: "policy_blocked",
      };
    }

    // Arg validation + substitution.
    const sub = substituteArguments(
      skill.body_markdown,
      skill.frontmatter.arguments,
      providedArgs,
    );
    if (sub.missing_required.length > 0) {
      return {
        tool_name: SKILL_TOOL_NAME,
        success: false,
        output: `ESKILL_MISSING_ARG: missing required args: ${sub.missing_required.join(", ")}`,
        error: "ESKILL_MISSING_ARG",
        class: "recoverable",
      };
    }

    // Emit events (advisory).
    deps.emitDirect("skill_invoked", {
      name,
      agent_id: agentId,
      args: providedArgs ?? {},
    });
    if (skill.frontmatter.allowedTools && skill.frontmatter.allowedTools.length > 0) {
      deps.emitDirect("skill_tool_scope_applied", {
        name,
        agent_id: agentId,
        allowedTools: skill.frontmatter.allowedTools,
      });
    }

    return {
      tool_name: SKILL_TOOL_NAME,
      success: true,
      output: sub.substituted,
      class: "ok",
      state_delta: { skill_depth: depth + 1 },
    };
  };

  return {
    name: SKILL_TOOL_NAME,
    description: SKILL_TOOL_DESCRIPTION,
    parameters: SKILL_TOOL_PARAMETERS,
    handler,
  };
}
