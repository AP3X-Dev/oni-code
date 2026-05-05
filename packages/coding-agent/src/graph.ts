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
import { makeLoopHaltNode } from "./nodes/loop-halt.js";
import type { LoopDetector } from "./loop-detector.js";
import type { RollbackLedger } from "./rollback-ledger.js";
import type { BashController } from "./tools/bash.js";
import type { PermissionManager } from "./permissions/manager.js";
import type { EvaluationContext, PermissionDecision } from "./types.js";
import type { HooksEngine } from "./hooks/index.js";
import type { SkillRegistry } from "./skills/registry.js";
import type { StorageHealth } from "./http/storage-health.js";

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
  /**
   * S01 — optional divergence detector. Forwarded to llm-call (for
   * per-turn reset) and tool-executor (for the observe-before-dispatch
   * check). Per-AgentRuntime instance; do not share across runtimes.
   */
  loopDetector?: LoopDetector;
  /**
   * S02 — rollback ledger. Forwarded to tool-executor for auto-rollback
   * replay on test_command failure.
   */
  rollbackLedger?: RollbackLedger;
  /**
   * S02 — BashController used by tool-executor to run
   * `settings.edit.test_command`. Usually the same controller that powers
   * the `bash` tool, so its cwd/env stay consistent.
   */
  bashController?: BashController;
  /**
   * S05 — permission manager + prompt transport. When both are present, the
   * tool-executor gates every dispatch through the manager and parks on
   * prompt decisions via `awaitPrompt` (typically `runtime.awaitPrompt`).
   */
  permissionManager?: PermissionManager;
  awaitPrompt?: (
    promptId: string,
    ctx: EvaluationContext,
    timeoutMs: number,
  ) => Promise<PermissionDecision>;
  /**
   * S05 — direct event emitter for permission events that must reach the
   * runtime BEFORE the node returns (in particular, `permission_prompt`,
   * which precedes an awaited promise). Wired in main.ts to the runtime's
   * `emit` callback or the stream-writer-equivalent of the RPC path.
   */
  emitDirect?: (event: string, payload: Record<string, unknown>) => void;
  /**
   * S06 — lifecycle hooks dispatcher. Forwarded to tool-executor (PreToolUse
   * gate, PostToolUse / PostToolUseFailure observation) and compaction
   * (PreCompact gate, PostCompact observation). Absent = no hook dispatch
   * from graph nodes; runtime-level hooks still work independently.
   */
  hooksEngine?: HooksEngine;
  /**
   * S08 — dispatch driver for cheap-model summary resolution. When the
   * compaction node's `settings.compaction.summary_model` is set, the
   * summarizer call routes via `dispatchDriver.getDriver(summary_model)`.
   * Shape is intentionally minimal (not the concrete DispatchDriver class)
   * so tests can inject a stub.
   */
  dispatchDriver?: { getDriver(modelName: string): LLMStreamDriver };
  /**
   * S08 — reader for file restoration. The compaction node calls this once
   * per restored file after picking the top-K from `state.file_freshness`.
   * Returns `null` when the file is missing / unreadable. Wired to
   * `fs.promises.readFile` by main.ts; tests inject an in-memory map.
   */
  readFile?: (path: string) => Promise<Buffer | null>;
  /**
   * S07 — skill registry. When present, the system-prompt-builder node
   * uses `activeFor({cwd, agent_role})` to populate the 'Available
   * Skills' section + the cache fingerprint.
   */
  skillRegistry?: SkillRegistry;
  /**
   * HTTP/storage observability sink. Nodes use this only around best-effort
   * SessionStore writes that would otherwise swallow durability failures.
   */
  storageHealth?: StorageHealth;
  /**
   * S07 — live cwd reader; typically `() => runtime.cwd` so `setCwd()`
   * mutations propagate to the system prompt.
   */
  getRuntimeCwd?: () => string;
  /**
   * S09 — intra-turn checkpoint callback forwarded to tool-executor. Wired
   * in main.ts to `(info) => runtime.emitCheckpoint(info)`. Absent = no
   * checkpoint SessionEntries written (legacy path / tests without runtime).
   */
  emitCheckpoint?: (info: {
    turn_index: number;
    agent_id: string;
    last_tool_call_id: string | null;
    messages_length: number;
    state_subset: {
      turn_count: number;
      compact_escalation_level: number;
      skill_depth: number;
      halt_reason: string | null;
      aborted: boolean;
    };
  }) => void;
};

export function routeAfterLLM(state: CodingAgentState): string {
  // S01 — halt path wins over every other route. Set by llm-call's turn-cap
  // check (before streaming) or by tool-executor's divergence observer
  // (after a tool was about to dispatch). In both cases `aborted` is also
  // true, but we route to loop_halt first so the structured event + session
  // entry fire before END.
  if (state.halt_reason) return "halted";
  if (state.aborted) return "aborted";
  if (state.compact_needed) return "compact";
  if (state.pending_tools.length > 0) return "tool";
  if (state.settings.hitl_mode) return "hitl";
  return "done";
}

export function routeAfterToolExecutor(state: CodingAgentState): string {
  // S01 — the tool-executor's divergence check writes halt_reason before
  // returning. Route to loop_halt so the halt is observable; otherwise
  // continue the normal tool → llm-call loop.
  return state.halt_reason ? "halted" : "continue";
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
    ...(deps.skillRegistry ? { skillRegistry: deps.skillRegistry } : {}),
    ...(deps.getRuntimeCwd ? { getRuntimeCwd: deps.getRuntimeCwd } : {}),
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
    ...(deps.loopDetector ? { loopDetector: deps.loopDetector } : {}),
    ...(deps.storageHealth ? { storageHealth: deps.storageHealth } : {}),
  }));
  graph.addNode("tool_executor", makeToolExecutorNode({
    toolHost: deps.toolHost,
    ...(deps.sessionStore ? { sessionStore: deps.sessionStore } : {}),
    ...(threadIdReader ? { getThreadId: threadIdReader } : {}),
    ...(deps.timer ? { timer: deps.timer } : {}),
    ...(deps.loopDetector ? { loopDetector: deps.loopDetector } : {}),
    ...(deps.rollbackLedger ? { rollbackLedger: deps.rollbackLedger } : {}),
    ...(deps.bashController ? { bashController: deps.bashController } : {}),
    ...(deps.permissionManager ? { permissionManager: deps.permissionManager } : {}),
    ...(deps.awaitPrompt ? { awaitPrompt: deps.awaitPrompt } : {}),
    ...(deps.emitDirect ? { emitDirect: deps.emitDirect } : {}),
    ...(deps.hooksEngine ? { hooksEngine: deps.hooksEngine } : {}),
    ...(deps.emitCheckpoint ? { emitCheckpoint: deps.emitCheckpoint } : {}),
    ...(deps.storageHealth ? { storageHealth: deps.storageHealth } : {}),
    defaultCwd: deps.cwd,
  }));
  graph.addNode("hitl", makeHITLNode());
  graph.addNode("compaction", makeCompactionNode({
    driver: deps.driver,
    modelName: deps.modelName,
    thinkingLevel: deps.thinkingLevel,
    ...(deps.sessionStore ? { sessionStore: deps.sessionStore } : {}),
    ...(threadIdReader ? { getThreadId: threadIdReader } : {}),
    ...(deps.hooksEngine ? { hooksEngine: deps.hooksEngine } : {}),
    ...(deps.emitDirect ? { emitDirect: deps.emitDirect } : {}),
    // S08 — summary_model routing + file restoration reader.
    ...(deps.dispatchDriver ? { dispatchDriver: deps.dispatchDriver } : {}),
    ...(deps.readFile ? { readFile: deps.readFile } : {}),
    defaultCwd: deps.cwd,
  }));
  // S01 — halt node. Emits structured turn_halted event + halt session entry,
  // then the graph routes to END.
  graph.addNode("loop_halt", makeLoopHaltNode({
    ...(deps.sessionStore ? { sessionStore: deps.sessionStore } : {}),
    ...(threadIdReader ? { getThreadId: threadIdReader } : {}),
  }));

  graph.addEdge(START, "system_prompt_builder");
  graph.addEdge("system_prompt_builder", "llm_call");

  graph.addConditionalEdges("llm_call", routeAfterLLM, {
    halted: "loop_halt",
    aborted: END,
    compact: "compaction",
    tool: "tool_executor",
    hitl: "hitl",
    done: END,
  });

  // S01 — tool-executor may set halt_reason if divergence was detected on
  // the head pending tool. Route to loop_halt in that case.
  graph.addConditionalEdges("tool_executor", routeAfterToolExecutor, {
    halted: "loop_halt",
    continue: "llm_call",
  });
  graph.addEdge("compaction", "llm_call");
  graph.addEdge("hitl", "llm_call");
  graph.addEdge("loop_halt", END);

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
