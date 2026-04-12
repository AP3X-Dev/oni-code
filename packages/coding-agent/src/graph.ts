import { StateGraph, START, END } from "@oni.bot/core";
import { SqliteCheckpointer } from "@oni.bot/core/checkpointers";
import { codingAgentChannels, type CodingAgentState } from "./state.js";

/**
 * Routing decision for the post-LLM conditional edge.
 *
 *   aborted → END
 *   compact → compaction (auto-retry on overflow)
 *   tool    → tool_executor
 *   hitl    → hitl (when settings.hitl_mode is true)
 *   done    → END
 */
export function routeAfterLLM(state: CodingAgentState): string {
  if (state.aborted) return "aborted";
  if (state.compact_needed) return "compact";
  if (state.pending_tools.length > 0) return "tool";
  if (state.settings.hitl_mode) return "hitl";
  return "done";
}

/**
 * Construct the coding-agent graph topology. Nodes are registered as stubs
 * returning no-op state patches; G12 replaces `system_prompt_builder`,
 * `llm_call`, and `tool_executor` with real implementations, and G13
 * fleshes out the `compaction` node.
 */
export function buildCodingAgentGraph(): StateGraph<CodingAgentState> {
  const graph = new StateGraph<CodingAgentState>({ channels: codingAgentChannels });

  // Stub nodes — real implementations land in G12 / G13.
  graph.addNode("system_prompt_builder", async () => ({}));
  graph.addNode("llm_call", async () => ({}));
  graph.addNode("tool_executor", async () => ({}));
  graph.addNode("hitl", async () => ({}));
  graph.addNode("compaction", async () => ({}));

  graph.addEdge(START, "system_prompt_builder");
  graph.addEdge("system_prompt_builder", "llm_call");

  graph.addConditionalEdges("llm_call", routeAfterLLM, {
    aborted: END,
    compact: "compaction",
    tool: "tool_executor",
    hitl: "hitl",
    done: END,
  });

  graph.addEdge("tool_executor", "llm_call");
  graph.addEdge("compaction", "llm_call");
  graph.addEdge("hitl", "llm_call");

  return graph;
}

export type CompileCodingAgentOptions = {
  /** Path to the SQLite DB for the checkpointer (same DB used by SessionStore). */
  dbPath: string;
};

/**
 * Compile the graph with a `SqliteCheckpointer` and `interruptBefore: ["hitl"]`
 * so human-in-the-loop resumes via `compiled.resume({ threadId, resumeId })`.
 *
 * `SqliteCheckpointer` uses a private constructor + async static factory
 * (`SqliteCheckpointer.create(dbPath)`). HOST_RUNTIME.md's `new SqliteCheckpointer({ dbPath })`
 * example is inaccurate against @oni.bot/core ^1.3.0 — see advisor-log Decision 10.
 */
export async function compileCodingAgentGraph(options: CompileCodingAgentOptions) {
  const graph = buildCodingAgentGraph();
  const checkpointer = await SqliteCheckpointer.create<CodingAgentState>(options.dbPath);
  const compiled = graph.compile({ checkpointer, interruptBefore: ["hitl"] });
  return { compiled, checkpointer };
}
