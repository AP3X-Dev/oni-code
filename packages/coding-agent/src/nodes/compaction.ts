import type { NodeFn } from "@oni.bot/core";
import type { CodingAgentState } from "../state.js";

/**
 * Placeholder compaction node — the real token-aware summarizer lands in G13.
 * For now it simply clears `compact_needed` so the graph can make progress
 * without looping.
 */
export function makeCompactionNode(): NodeFn<CodingAgentState> {
  return async () => ({ compact_needed: false, compact_reason: null });
}
