import type { NodeFn } from "@oni.bot/core";
import { buildSystemPrompt } from "../system-prompt.js";
import type { CodingAgentState } from "../state.js";
import type { ToolHost } from "../tool-host.js";
import type { SystemPromptCache } from "../system-prompt-cache.js";
import type { ThinkingLevel } from "../types.js";
import type { SkillRegistry } from "../skills/registry.js";

export type SystemPromptBuilderDeps = {
  toolHost: ToolHost;
  cwd: string;
  configRoot: string;
  modelName: string;
  thinkingLevel: ThinkingLevel;
  cliFlags?: { systemPrompt?: string; appendSystemPrompt?: string };
  /**
   * Per-session system-prompt cache (Item #9). When provided, repeated turns
   * with identical file contents skip the disk walk.
   */
  cache?: SystemPromptCache;
  /**
   * S07 — skill registry pointer. When present, the builder computes the
   * active skill set per turn (keyed by runtime cwd + agent_role from
   * state) and passes it to `buildSystemPrompt` for the 'Available
   * Skills' section. Absent → no Skills v2 section is rendered.
   */
  skillRegistry?: SkillRegistry;
  /**
   * S07 — optional override for the cwd used when computing active
   * skills (typically points at the live `runtime.cwd` via a getter so
   * `setCwd()` takes effect immediately). Falls back to `deps.cwd`.
   */
  getRuntimeCwd?: () => string;
};

/**
 * Node that rebuilds the system prompt + available tools on every turn.
 * Returning the new system_prompt + available_tools patches the graph state
 * for downstream nodes (llm_call in particular).
 */
export function makeSystemPromptBuilderNode(deps: SystemPromptBuilderDeps): NodeFn<CodingAgentState> {
  return async (state) => {
    // Refresh the tool schema list from the registry — extensions hot-reload
    // might have changed it since the last turn.
    const toolSchemas = deps.toolHost.registry.asSchema().map((s) => ({
      name: s.function.name,
      description: s.function.description,
      parameters: s.function.parameters as {
        type: "object";
        properties: Record<string, unknown>;
        required?: string[];
        additionalProperties?: boolean;
      },
    }));

    // State-first for model/thinking so RPC `set_model` / `set_thinking_level`
    // not only reach the driver (llm-call) but also reach the <environment>
    // footer in the prompt AND the prompt cache fingerprint (Item #3 v2).
    // Without this, the assistant's self-reported model can diverge from the
    // one actually invoked, and the cache can serve a stale prompt after a
    // model switch.
    const effectiveModel = state.model !== "" ? state.model : deps.modelName;
    const effectiveThinking =
      state.thinking_level !== "" ? state.thinking_level : deps.thinkingLevel;

    // S07 — compute active Skills v2 set for the current cwd + role. We
    // use the RUNTIME cwd (which setCwd() mutates) rather than the
    // compile-time deps.cwd so path-scoped activation tracks dir changes.
    const runtimeCwd = deps.getRuntimeCwd?.() ?? deps.cwd;
    const activeSkillsV2 = deps.skillRegistry
      ? deps.skillRegistry.activeFor({
          cwd: runtimeCwd,
          agent_role: state.agent_role,
        })
      : undefined;

    // S10 — plan-mode banner factors. When active, resolve the plan file
    // path from state.settings for the banner text + cache key.
    const planModeActive = state.plan_mode_active === true;
    const planFilePath = planModeActive
      ? state.settings.plan_mode?.plan_file_path ?? ".oni/plan.md"
      : undefined;

    // S11 — active tasks banner. Non-terminal total drives visibility;
    // breakdown provides the pending/in_progress/completed fill-in. When no
    // task_counts channel is wired (older tests), both fields stay undefined
    // and the banner is suppressed.
    const tc = state.task_counts;
    const activeTaskCount =
      tc !== undefined ? tc.pending + tc.in_progress : 0;
    const activeTaskBreakdown = tc;

    const buildInput = {
      cwd: runtimeCwd,
      configRoot: deps.configRoot,
      settings: state.settings,
      skills: state.skills,
      tools: toolSchemas,
      flags: deps.cliFlags ?? {},
      modelName: effectiveModel,
      thinkingLevel: effectiveThinking,
      ...(activeSkillsV2 !== undefined ? { activeSkillsV2 } : {}),
      ...(planModeActive ? { planModeActive: true, planFilePath } : {}),
      ...(activeTaskCount > 0
        ? { activeTaskCount, activeTaskBreakdown }
        : {}),
      // S12-minimal — agent_role + parent_agent_id surface the subagent
      // banner in `buildSystemPrompt` and factor the cache key.
      agentRole: state.agent_role,
      ...(state.parent_agent_id !== null && state.parent_agent_id !== undefined
        ? { parentAgentId: state.parent_agent_id }
        : {}),
    };
    const system = deps.cache
      ? await deps.cache.get(buildInput, buildSystemPrompt)
      : await buildSystemPrompt(buildInput);

    return {
      system_prompt: system,
      available_tools: toolSchemas,
    };
  };
}
