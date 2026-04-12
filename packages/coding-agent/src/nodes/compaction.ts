import type { NodeFn } from "@oni.bot/core";
import { getStreamWriter } from "@oni.bot/core";
import { RemoveMessage } from "@oni.bot/core/messages";
import type { CodingAgentState } from "../state.js";
import type { LLMStreamDriver } from "../llm-driver.js";
import type { ThinkingLevel } from "../types.js";
import { compact, estimateTokens } from "../compaction.js";

export type CompactionNodeDeps = {
  /** Optional — when absent, the node is a no-op (test/stub path). */
  driver?: LLMStreamDriver;
  modelName?: string;
  thinkingLevel?: ThinkingLevel;
  /** Optional custom instructions (e.g. from `/compact <custom text>`). */
  customInstructions?: string;
};

/**
 * Token-aware compaction node. Reads `compact_reason` to distinguish
 * threshold/overflow/manual paths. Always resets compact_needed on exit so
 * the graph can continue.
 */
export function makeCompactionNode(deps: CompactionNodeDeps = {}): NodeFn<CodingAgentState> {
  return async (state) => {
    const writer = getStreamWriter();
    const trigger = state.compact_reason ?? "manual";
    writer?.emit?.("compaction_start", { reason: trigger });

    // If no driver is configured (test stub), fall back to no-op behavior.
    if (!deps.driver) {
      return { compact_needed: false, compact_reason: null };
    }

    const result = await compact({
      messages: [...state.messages],
      trigger,
      settings: state.settings,
      driver: deps.driver,
      modelName: deps.modelName ?? "summarizer",
      thinkingLevel: deps.thinkingLevel ?? "off",
      ...(deps.customInstructions ? { customInstructions: deps.customInstructions } : {}),
    });

    // Build the patch: remove the pre-cut messages, append the summary + kept tail.
    // messagesChannel understands RemoveMessage to drop by id.
    const removals = state.messages
      .slice(0, result.firstKeptIndex)
      .map((m) => new RemoveMessage(m.id ?? ""));
    const kept = estimateTokens(result.messages);

    writer?.emit?.("compaction_end", { kept_tokens: kept });

    // messagesChannel() accepts MessageUpdate (Message | RemoveMessage | UpdateMessage)
    // in updates, but CodingAgentState declares messages: Message[] for the
    // read-side type. The reducer handles the wider union at runtime; widen
    // for the update payload only.
    return {
      messages: [...removals, ...result.messages],
      compact_needed: false,
      compact_reason: null,
    } as unknown as Partial<CodingAgentState>;
  };
}
