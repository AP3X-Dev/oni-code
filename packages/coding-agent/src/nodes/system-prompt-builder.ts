import type { NodeFn } from "@oni.bot/core";
import { buildSystemPrompt } from "../system-prompt.js";
import type { CodingAgentState } from "../state.js";
import type { ToolHost } from "../tool-host.js";
import type { SystemPromptCache } from "../system-prompt-cache.js";
import type { ThinkingLevel } from "../types.js";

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

    const buildInput = {
      cwd: deps.cwd,
      configRoot: deps.configRoot,
      settings: state.settings,
      skills: state.skills,
      tools: toolSchemas,
      flags: deps.cliFlags ?? {},
      modelName: deps.modelName,
      thinkingLevel: deps.thinkingLevel,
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
