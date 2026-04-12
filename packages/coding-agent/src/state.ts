import { lastValue } from "@oni.bot/core";
import { messagesChannel, type Message } from "@oni.bot/core/messages";
import type { Settings, Skill, ThinkingLevel, ToolCall, ToolSchema } from "./types.js";
import { defaultSettings } from "./defaults.js";

/**
 * Graph state for the coding agent. Declared as a plain structural type —
 * we deliberately **do not** use `Annotation.Root(...)` (PRP D2).
 */
export type CodingAgentState = {
  messages: Message[];
  pending_tools: ToolCall[];
  system_prompt: string;
  skills: Skill[];
  settings: Settings;
  compact_needed: boolean;
  compact_reason: "overflow" | "threshold" | "manual" | null;
  available_tools: ToolSchema[];
  aborted: boolean;
  turn_index: number;
  /**
   * Set true after an overflow-triggered compaction runs. Cleared by llm_call
   * on a successful stream (no compact_needed). Detects second consecutive
   * overflow so the graph can abort instead of looping indefinitely.
   */
  overflow_attempted: boolean;
  /**
   * Active model name for the turn. When empty, nodes fall back to their
   * compile-time `modelName` dep. Set on every turn by the runtime from the
   * RPC `set_model` handler (or CLI / SDK config).
   */
  model: string;
  /**
   * Active thinking level for the turn. Same fallback semantics as `model`.
   */
  thinking_level: ThinkingLevel | "";
};

/**
 * Channel schema passed to `new StateGraph<CodingAgentState>({ channels })`.
 * `messagesChannel()` is the smart reducer; everything else is last-value.
 */
export const codingAgentChannels = {
  messages: messagesChannel(),
  pending_tools: lastValue<ToolCall[]>(() => []),
  system_prompt: lastValue<string>(() => ""),
  skills: lastValue<Skill[]>(() => []),
  settings: lastValue<Settings>(() => defaultSettings()),
  compact_needed: lastValue<boolean>(() => false),
  compact_reason: lastValue<CodingAgentState["compact_reason"]>(() => null),
  available_tools: lastValue<ToolSchema[]>(() => []),
  aborted: lastValue<boolean>(() => false),
  turn_index: lastValue<number>(() => 0),
  overflow_attempted: lastValue<boolean>(() => false),
  model: lastValue<string>(() => ""),
  thinking_level: lastValue<ThinkingLevel | "">(() => ""),
};
