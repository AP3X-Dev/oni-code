import type { ONICheckpointer } from "@oni.bot/core";
import type { CodingAgentState } from "./state.js";

/**
 * Name of the graph's entry-successor node. This is the node that `START`
 * fans out to in `buildCodingAgentGraph()`. Kept as a constant here so that
 * `restartThreadForNextTurn()` doesn't need to introspect the compiled graph
 * to decide where to resume.
 */
export const GRAPH_ENTRY_NODE = "system_prompt_builder";

/**
 * After a turn completes (graph reaches END), the checkpointer saves a
 * checkpoint whose `nextNodes` array is empty. On a subsequent
 * `compiled.stream()` call with the same threadId, the Pregel runner loads
 * that checkpoint and sees no pending work — the main superstep loop exits
 * immediately and the user's new input is silently dropped.
 *
 * This helper detects the "terminal-checkpoint" condition and rewrites
 * `nextNodes` back to the graph's entry-successor so the next stream() call
 * re-enters the graph from the top while preserving accumulated state
 * (message history, etc.) via the checkpointer's existing `state` field.
 *
 * No-op when:
 *   - no checkpointer configured,
 *   - no prior checkpoint exists (first turn),
 *   - the checkpoint is mid-execution (e.g. paused on an HITL interrupt).
 *
 * Returns true when a reset was written, false otherwise. Best-effort — a
 * checkpointer failure surfaces to the caller as a thrown error (caller may
 * choose to ignore).
 */
export async function restartThreadForNextTurn(
  checkpointer: ONICheckpointer<CodingAgentState> | null | undefined,
  threadId: string,
  entryNode: string = GRAPH_ENTRY_NODE,
): Promise<boolean> {
  if (!checkpointer) return false;
  const cp = await checkpointer.get(threadId);
  if (!cp) return false;

  // Only rewrite when the graph actually terminated. The Pregel runner saves
  // either an empty nextNodes array OR a singleton `["__end__"]` when the
  // last routing decision pointed at END. Both mean "no work, stop".
  const isTerminal =
    cp.nextNodes.length === 0 ||
    cp.nextNodes.every((n) => n === "__end__" || n === "END");
  if (!isTerminal) return false;

  await checkpointer.put({
    ...cp,
    nextNodes: [entryNode],
    timestamp: Date.now(),
  });
  return true;
}
