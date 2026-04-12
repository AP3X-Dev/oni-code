import { StateGraph, START, END } from "@oni.bot/core";
import { SqliteCheckpointer } from "@oni.bot/core/checkpointers";
import { codingAgentChannels, type CodingAgentState } from "./state.js";
import type { ToolHost } from "./tool-host.js";
import type { LLMStreamDriver } from "./llm-driver.js";
import type { ThinkingLevel } from "./types.js";
import type { SessionStore } from "./session-store.js";
import type { makeTimer } from "./timing.js";
import type { SystemPromptCache } from "./system-prompt-cache.js";
import { makeSystemPromptBuilderNode } from "./nodes/system-prompt-builder.js";
import { makeLLMCallNode } from "./nodes/llm-call.js";
import { makeToolExecutorNode } from "./nodes/tool-executor.js";
import { makeHITLNode } from "./nodes/hitl.js";
import { makeCompactionNode } from "./nodes/compaction.js";

export type GraphDeps = {
  toolHost: ToolHost;
  driver: LLMStreamDriver;
  cwd: string;
  configRoot: string;
  modelName: string;
  thinkingLevel: ThinkingLevel;
  cliFlags?: { systemPrompt?: string; appendSystemPrompt?: string };
  /** Optional — when provided, compaction persists entries to the session tree (G13a). */
  sessionStore?: SessionStore;
  /**
   * Initial thread id used when compiling — persists as a fallback for
   * nodes that don't receive `getThreadId`. See `getThreadId` below for
   * why nodes must read live rather than compile-bound.
   */
  threadId?: string;
  /**
   * Live reader for the active thread-id. Forwarded to node deps so RPC
   * session switches (`new_session`, `switch_session`, `fork`) take effect
   * on persistence and compaction without recompiling the graph. When
   * present, overrides `threadId`. Typically wired as `() => runtime.threadId`.
   */
  getThreadId?: () => string | undefined;
  /**
   * Shared signal ref written by the runtime at prompt start. llm-call reads
   * it so `runtime.abort()` cancels upstream driver calls (Item #4c).
   */
  signalRef?: { signal: AbortSignal | undefined };
  /**
   * Optional timer (from `makeTimer()`). When provided, each node wraps its
   * main body in `timer.start(phase)` / stop so `ONI_TIMING=1` produces a
   * per-phase log (Item #8).
   */
  timer?: ReturnType<typeof makeTimer>;
  /**
   * Optional per-session system-prompt cache (Item #9). When provided, the
   * system-prompt-builder node reuses the cached result across turns with
   * mtime-based invalidation.
   */
  systemPromptCache?: SystemPromptCache;
  /**
   * Live read of the RPC `set_auto_compaction` toggle. When it returns false,
   * the pre-stream threshold check in llm-call is skipped. Required for the
   * toggle to have a downstream consumer (Item #4 v2).
   */
  getAutoCompaction?: () => boolean;
  /**
   * Returns the active model's context window in tokens, or undefined when
   * unknown. Drives llm-call's proactive threshold-based compaction.
   */
  getContextWindow?: () => number | undefined;
};

export function routeAfterLLM(state: CodingAgentState): string {
  if (state.aborted) return "aborted";
  if (state.compact_needed) return "compact";
  if (state.pending_tools.length > 0) return "tool";
  if (state.settings.hitl_mode) return "hitl";
  return "done";
}

export function buildCodingAgentGraph(deps: GraphDeps): StateGraph<CodingAgentState> {
  const graph = new StateGraph<CodingAgentState>({ channels: codingAgentChannels });

  graph.addNode("system_prompt_builder", makeSystemPromptBuilderNode({
    toolHost: deps.toolHost,
    cwd: deps.cwd,
    configRoot: deps.configRoot,
    modelName: deps.modelName,
    thinkingLevel: deps.thinkingLevel,
    ...(deps.cliFlags ? { cliFlags: deps.cliFlags } : {}),
    ...(deps.systemPromptCache ? { cache: deps.systemPromptCache } : {}),
  }));
  // Thread-id resolver forwarded to every persistence-touching node. Prefer
  // the live `getThreadId` thunk; otherwise pin the compile-time id so
  // existing tests (which pass only `threadId`) keep working.
  const threadIdReader: (() => string | undefined) | undefined = deps.getThreadId
    ? deps.getThreadId
    : deps.threadId !== undefined
      ? () => deps.threadId
      : undefined;

  graph.addNode("llm_call", makeLLMCallNode({
    driver: deps.driver,
    modelName: deps.modelName,
    thinkingLevel: deps.thinkingLevel,
    ...(deps.sessionStore ? { sessionStore: deps.sessionStore } : {}),
    ...(threadIdReader ? { getThreadId: threadIdReader } : {}),
    ...(deps.signalRef ? { signalRef: deps.signalRef } : {}),
    ...(deps.timer ? { timer: deps.timer } : {}),
    ...(deps.getAutoCompaction ? { getAutoCompaction: deps.getAutoCompaction } : {}),
    ...(deps.getContextWindow ? { getContextWindow: deps.getContextWindow } : {}),
  }));
  graph.addNode("tool_executor", makeToolExecutorNode({
    toolHost: deps.toolHost,
    ...(deps.sessionStore ? { sessionStore: deps.sessionStore } : {}),
    ...(threadIdReader ? { getThreadId: threadIdReader } : {}),
    ...(deps.timer ? { timer: deps.timer } : {}),
  }));
  graph.addNode("hitl", makeHITLNode());
  graph.addNode("compaction", makeCompactionNode({
    driver: deps.driver,
    modelName: deps.modelName,
    thinkingLevel: deps.thinkingLevel,
    ...(deps.sessionStore ? { sessionStore: deps.sessionStore } : {}),
    ...(threadIdReader ? { getThreadId: threadIdReader } : {}),
  }));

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

export type CompileCodingAgentOptions = GraphDeps & {
  dbPath: string;
};

export async function compileCodingAgentGraph(options: CompileCodingAgentOptions) {
  const graph = buildCodingAgentGraph(options);
  const checkpointer = await SqliteCheckpointer.create<CodingAgentState>(options.dbPath);
  const compiled = graph.compile({ checkpointer, interruptBefore: ["hitl"] });
  return { compiled, checkpointer };
}
