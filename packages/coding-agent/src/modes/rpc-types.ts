/**
 * Opt-8 Item #7 — RPC event + envelope types + `RpcContext` interface,
 * extracted from `modes/rpc.ts` so the dispatch file can finish under
 * the god-object threshold. Behavioural code (createRpcHandlers,
 * handleRpcLine, runRpcServer, requireGraphHook) stays in `rpc.ts`;
 * this file is types only.
 *
 * `rpc.ts` re-exports every public symbol here for back-compat with
 * callers that import from `./rpc.js`.
 */

import type { SessionStore } from "../session-store.js";
import type {
  ThinkingLevel,
  PermissionMode,
  Rule,
  RuleSource,
  ResumeStrategy,
  ResumeResult,
  PlanRollbackResult,
  TaskCounts,
  TaskRecord,
  TaskStatus,
} from "../types.js";
import type { ModelRecord } from "../model-resolver.js";
import type { SkillRegistry } from "../skills/registry.js";

export type RpcCommandEnvelope = {
  id?: string;
  type: string;
  [key: string]: unknown;
};

export type RpcResponse = {
  id?: string;
  type: "response";
  command: string;
  success: boolean;
  data?: unknown;
  error?: string;
};

export type RpcEvent = { type: string } & Record<string, unknown>;

/**
 * S01 — structured payload shape for the `turn_halted` event. Fired once
 * per halted turn, immediately before the trailing `turn_end` event (whose
 * `stop_reason` becomes `"halted"`). This is additive on the open RpcEvent
 * union — existing consumers keep working; they can discriminate on `type`.
 */
export type TurnHaltedEvent = {
  type: "turn_halted";
  agent_id: string;
  agent_role: string;
  reason: "turn_cap" | "loop_detected" | "unrecoverable_error";
  detail: Record<string, unknown>;
  turn_index: number;
};

/**
 * S02 — per-file rollback event. Emitted once per restored path. Additive
 * on the open RpcEvent union.
 */
export type ToolRolledBackEvent = {
  type: "tool_rolled_back";
  agent_id: string;
  tool: string;
  path: string;
  reason: string;
  over_cap?: boolean;
};

/**
 * S02 — emitted per retry attempt on a `class:"transient"` handler return.
 */
export type ToolRetryEvent = {
  type: "tool_retry";
  agent_id: string;
  tool: string;
  attempt: number;
  reason: string;
};

export type RpcContext = {
  sessionStore: SessionStore;
  currentSessionId: string | null;
  modelRegistry: readonly ModelRecord[];
  autoCompaction: boolean;
  autoRetry: boolean;
  currentModel: { provider: string; id: string } | null;
  currentThinking: ThinkingLevel;
  /**
   * Called by set_* / state-mutating handlers to emit events to the RPC
   * event stream. Wired to the server's OutputGuard in runRpcServer.
   */
  emitEvent?: (event: RpcEvent) => void;
  /** Called when the user issues `prompt`. The hook is expected to drive a graph turn and emit events through `emitEvent`. */
  onPrompt?: (args: { text: string; images?: unknown[]; streaming_behavior?: "steer" | "follow_up" }) => Promise<void>;
  onSteer?: (text: string) => Promise<void>;
  onFollowUp?: (text: string) => Promise<void>;
  onAbort?: () => Promise<void>;
  onAbortBash?: () => Promise<void>;
  onCompact?: (customInstructions?: string) => Promise<void>;
  /**
   * S02 — called by the `rollback_turn` command. Runtime implementation
   * must call its own ledger.replay() path and return the restored file
   * list. Throws if invoked mid-turn.
   */
  onRollbackTurn?: (args: {
    agent_id?: string;
    turn_index?: number;
    reason?: string;
  }) => Promise<{ rolled_back_files: string[] }>;
  /**
   * S04 — background bash task introspection + control. Runtime wiring
   * delegates to `runtime.bashRegistry.{list,get,kill}`. When unwired,
   * the corresponding command reports a clear "not implemented" error
   * via `requireGraphHook`.
   */
  onBashTaskList?: (args: {
    agent_id?: string;
    state?: "running" | "finished";
  }) => Promise<{ tasks: Array<Record<string, unknown>> }>;
  onBashTaskGet?: (args: { task_id: string }) => Promise<{ task: Record<string, unknown> | null }>;
  onBashTaskKill?: (args: {
    task_id: string;
    signal?: "SIGTERM" | "SIGKILL";
  }) => Promise<{ killed: boolean; reason?: string }>;
  /**
   * S19-minimal — MCP bridge introspection. Read-only.
   */
  onMcpListServers?: () => Promise<{ servers: Array<{ id: string; tool_count: number }> }>;
  onMcpListTools?: (args: { server: string }) => Promise<{
    tools: Array<{ name: string; description: string; inputSchema: Record<string, unknown> }>;
  }>;
  /**
   * S19b — MCP resources. Each route is scoped by `server` id.
   */
  onMcpListResources?: (args: { server: string }) => Promise<{
    resources: Array<{
      uri: string;
      name: string;
      description?: string;
      mimeType?: string;
    }>;
  }>;
  onMcpReadResource?: (args: { server: string; uri: string }) => Promise<{
    contents: Array<{
      uri: string;
      mimeType?: string;
      text?: string;
      blob?: string;
    }>;
  }>;
  /**
   * S19c — MCP prompts. Each route is scoped by `server` id.
   */
  onMcpListPrompts?: (args: { server: string }) => Promise<{
    prompts: Array<{
      name: string;
      description?: string;
      arguments?: Array<{ name: string; description?: string; required?: boolean }>;
    }>;
  }>;
  onMcpGetPrompt?: (args: {
    server: string;
    name: string;
    arguments?: Record<string, unknown>;
  }) => Promise<{
    description?: string;
    messages: Array<{
      role: "user" | "assistant" | "system";
      content: { type: "text"; text: string };
    }>;
  }>;
  /**
   * Slice D — resolve a server-issued elicitation prompt. The host (TUI /
   * SDK) collected a response and is routing it back to the bridge,
   * which forwards it as a JSON-RPC result to the originating server.
   * Returns `{ ok: true }` on success or `{ error: "unknown_prompt_id" }`
   * if the prompt has timed out or never existed.
   */
  onMcpElicitationResolve?: (args: {
    prompt_id: string;
    response: unknown;
  }) => Promise<{ ok: true } | { error: "unknown_prompt_id" }>;
  /**
   * S18 — tool-search RPC. Routes to the deferred-tool registry; returns
   * matching schemas and promotes them onto the active tool host.
   */
  onToolSearch?: (args: {
    query: string;
    max_results?: number;
  }) => Promise<{
    tools: Array<{
      name: string;
      description: string;
      parameters: Record<string, unknown>;
      score?: number;
    }>;
    missing?: string[];
    promoted: string[];
  }>;
  /**
   * S17 — cursor-based tail of a background bash task. Reads bytes from
   * [cursor, cursor+max_bytes) on the per-task temp file (falling back to
   * the rolling in-memory tail). When `follow: true`, blocks up to
   * `timeout_ms` waiting for new bytes or a task-state transition.
   */
  onMonitorBashTask?: (args: {
    task_id: string;
    cursor?: number;
    follow?: boolean;
    timeout_ms?: number;
    max_bytes?: number;
  }) => Promise<{
    task_id: string;
    agent_id: string;
    state: "running" | "finished" | "killed" | "error";
    output: string;
    next_cursor: number;
    seq: number;
    finished: boolean;
    exit_code: number | null;
    exit_signal: string | null;
    duration_ms: number | null;
    truncated: boolean;
  }>;
  /**
   * S05 — permission manager hooks. Runtime wiring delegates to the
   * per-session `PermissionManager`. The `permission_decide` hook
   * delegates to the runtime's in-memory prompt registry
   * (`runtime.resolvePermissionPrompt`).
   */
  onSetPermissionMode?: (args: {
    mode: PermissionMode;
  }) => Promise<{ previous_mode: PermissionMode; mode: PermissionMode }>;
  onSetPermissionRule?: (args: {
    rule: Omit<Rule, "id" | "source"> & { id?: string };
    scope?: "local";
  }) => Promise<{ rule_id: string; source: RuleSource }>;
  onDeletePermissionRule?: (args: {
    rule_id: string;
    scope?: "local";
  }) => Promise<{ deleted: boolean }>;
  onListPermissionRules?: (args: {
    scope?: RuleSource;
  }) => Promise<{ rules: Rule[] }>;
  onPermissionDecide?: (args: {
    prompt_id: string;
    effect: "allow" | "deny" | "always_allow";
    reason?: string;
  }) => Promise<{ ack: boolean }>;
  /**
   * S06 — enumerate hooks registered in settings. Read-only. Returns the
   * flattened `{event, name, spec}` list the engine maintains. Absent hook
   * engine → empty list (vs. "not implemented").
   */
  onListHooks?: (args: {
    event?: string;
  }) => Promise<{
    hooks: Array<{ event: string; name: string; spec: Record<string, unknown> }>;
  }>;
  /**
   * Called after a session-mutation command (`new_session`, `switch_session`,
   * `fork`) changed `currentSessionId`. The caller wires this to
   * `runtime.setThreadId()` so the runtime's Pregel thread follows the RPC
   * session id — otherwise UI and execution diverge after a switch.
   */
  onSessionChange?: (newSessionId: string) => void;

  /**
   * S07 — skill registry + context for `list_skills` / `invoke_skill`.
   * Wired by main.ts when the runtime constructs a registry. Absent →
   * both commands return empty / "not wired" errors.
   */
  skillRegistry?: SkillRegistry;
  /** S07 — current runtime cwd, used as the default when `list_skills` doesn't receive one. */
  runtimeCwd?: string;
  /** S07 — current agent role for activation filtering. */
  agentRole?: "root" | "subagent" | "coordinator";

  /**
   * S09 — resume an interrupted turn per the runtime's stashed report.
   * Wired in main.ts / wireRpcContext to `runtime.resume(strategy)`. Absent
   * → command errors via `requireGraphHook`.
   */
  onResume?: (args: {
    thread_id?: string;
    strategy: ResumeStrategy;
  }) => Promise<ResumeResult>;

  /**
   * S09 — synthesize a drain entry without consuming items into a prompt.
   * Wired to `runtime.clearQueue(queue)`. Absent → command errors.
   */
  onClearQueue?: (args: {
    queue: "steering" | "follow_up";
  }) => Promise<{ cleared_item_ids: string[] }>;

  /**
   * S10 — plan-mode RPC hooks. Wire to `runtime.enterPlanMode` /
   * `runtime.exitPlanMode` / `runtime.rollbackPlan`. list_plans and get_plan
   * run directly against the session store (no runtime wiring needed).
   */
  onEnterPlanMode?: (args: { plan_description?: string }) => Promise<{
    plan_id: string;
    previous_mode: PermissionMode;
    plan_file_path: string;
  }>;
  onExitPlanMode?: (args: {
    approved: boolean;
    plan_summary?: string;
  }) => Promise<{ plan_id: string; approved: boolean; new_mode: PermissionMode }>;
  onRollbackPlan?: (args: {
    plan_id?: string;
    reason?: string;
  }) => Promise<PlanRollbackResult>;

  /**
   * S11 — task lifecycle hooks. Wire to `runtime.taskCreate/Update/List/Get/Stop`.
   * Caller agent_id is the runtime's own id when invoked through RPC.
   */
  onTaskCreate?: (args: {
    title: string;
    description?: string;
    priority?: "low" | "normal" | "high";
    depends_on?: string[];
    assignee_agent_id?: string;
    metadata?: Record<string, unknown>;
  }) => Promise<{ task: TaskRecord; counts: TaskCounts }>;
  onTaskUpdate?: (args: {
    task_id: string;
    status?: TaskStatus;
    title?: string;
    description?: string;
    priority?: "low" | "normal" | "high";
    metadata_patch?: Record<string, unknown>;
  }) => Promise<{ task: TaskRecord; counts: TaskCounts }>;
  onTaskList?: (args: {
    status?: TaskStatus | TaskStatus[];
    assignee_agent_id?: string;
    scope?: "mine" | "all";
    include_terminal?: boolean;
  }) => Promise<{
    tasks: Array<TaskRecord & { blocked_by_incomplete_deps: boolean }>;
  }>;
  onTaskGet?: (args: { task_id: string }) => Promise<{ task: TaskRecord | null }>;
  onTaskStop?: (args: {
    task_id: string;
    reason?: string;
  }) => Promise<{ task: TaskRecord; counts: TaskCounts }>;

  /**
   * S12-minimal — subagent lifecycle RPCs. Only two ship in S12-minimal;
   * SendMessage / WaitSubagent / ListSubagents / PruneSubagent / GetSubagent
   * are deferred to S12-extended.
   */
  onSpawnSubagent?: (args: Record<string, unknown>) => Promise<{
    subagent_id: string;
    subagent_thread_id: string;
    status: "completed" | "failed" | "aborted" | "running" | "backgrounded";
    halt_reason?: string;
    summary?: string;
  }>;
  onAbortSubagent?: (args: {
    subagent_id: string;
    reason?: string;
  }) => Promise<{ ack: boolean }>;

  /**
   * S12-extended — send a user-level follow-up into a running subagent.
   */
  onSendMessage?: (args: {
    subagent_id: string;
    message: string;
    wait?: boolean;
    timeout_ms?: number;
  }) => Promise<{
    subagent_id: string;
    enqueued_item_id?: string;
    waited: boolean;
    timed_out: boolean;
  }>;

  /** S12-extended — block until a subagent reaches terminal state. */
  onWaitSubagent?: (args: {
    subagent_id: string;
    timeout_ms?: number;
  }) => Promise<{
    subagent_id: string;
    status: "completed" | "failed" | "aborted";
    halt_reason?: string;
    summary?: string;
    timed_out: boolean;
  }>;

  /** S12-extended — list direct children or full lineage. */
  onListSubagents?: (args: {
    scope?: "direct" | "lineage";
  }) => Promise<{ subagents: import("../types.js").SubagentHandle[] }>;

  /** S12-extended — drop a terminal handle from the in-memory map. */
  onPruneSubagent?: (args: {
    subagent_id: string;
    remove_worktree?: boolean;
  }) => Promise<{ pruned: boolean }>;

  /** S12-extended — return the full SubagentHandle for `subagent_id`. */
  onGetSubagent?: (args: {
    subagent_id: string;
  }) => Promise<{ subagent: import("../types.js").SubagentHandle }>;

  /**
   * S12b — reconstruct a previously-spawned subagent whose runtime instance
   * was lost (crash-resume). The caller invokes this AFTER receiving a
   * `subagent_resumable` event on `setThreadId` or runtime construction.
   */
  onResumeSubagent?: (args: {
    subagent_id: string;
  }) => Promise<{ subagent: import("../types.js").SubagentHandle }>;

  /**
   * S13 — declarative N-worker swarm topologies. Wired to
   * `runtime.runSwarm`. The handler accepts the full {topology, tasks, ...}
   * args envelope and returns a `SwarmResult`. Swarm lifecycle events
   * (`swarm_started`, `swarm_task_spawned`, `swarm_task_completed`,
   * `swarm_completed`, `swarm_failed`, `swarm_aborted`, `swarm_timed_out`)
   * are bubbled through `ctx.emitEvent` from inside the runtime — no
   * dedicated handler needed for them.
   */
  onRunSwarm?: (
    args: import("../types.js").SwarmArgs,
  ) => Promise<import("../types.js").SwarmResult>;

  /**
   * S14 — supervisor-pattern coordinator. Wired to `runtime.startCoordinator`.
   * Worker profiles resolve from `settings.coordinator.worker_profiles`.
   * Lifecycle events (`coordinator_started`, `coordinator_completed`,
   * `coordinator_failed`, `coordinator_aborted`, `coordinator_timed_out`,
   * `coordinator_worker_backgrounded`, `scratchpad_written`) bubble via
   * `ctx.emitEvent` from inside the runtime — no dedicated handler.
   */
  onStartCoordinator?: (
    args: import("../types.js").CoordinatorArgs,
  ) => Promise<import("../types.js").CoordinatorResult>;
  /** S14 — read one scratchpad key or (key omitted) full snapshot. */
  onScratchpadRead?: (args: {
    coordinator_id: string;
    key?: string;
  }) => Promise<{ value: string | Record<string, string> }>;
  /** S14 — overwrite a scratchpad key. */
  onScratchpadWrite?: (args: {
    coordinator_id: string;
    key: string;
    value: string;
  }) => Promise<{ ok: boolean }>;
  /** S14 — append to a scratchpad key. */
  onScratchpadAppend?: (args: {
    coordinator_id: string;
    key: string;
    value: string;
  }) => Promise<{ ok: boolean }>;
  /** S14 — delete a scratchpad key. */
  onScratchpadDelete?: (args: {
    coordinator_id: string;
    key: string;
  }) => Promise<{ deleted: boolean }>;
  /** S14 — live snapshot of a coordinator's worker set. */
  onListCoordinatorWorkers?: (args: {
    coordinator_id: string;
  }) => Promise<{
    coordinator_id: string;
    workers: import("../types.js").CoordinatorWorkerResult[];
  }>;

  /** S15 — LSP: goto-definition at a 1-based file/line/column position. */
  onLspGotoDefinition?: (args: {
    file: string;
    line: number;
    column: number;
  }) => Promise<{ locations: import("../types.js").LspLocation[] }>;
  /** S15 — LSP: find-references at a 1-based file/line/column position. */
  onLspFindReferences?: (args: {
    file: string;
    line: number;
    column: number;
    include_declaration?: boolean;
  }) => Promise<{ locations: import("../types.js").LspLocation[] }>;
  /** S15 — LSP: hover markdown at a 1-based file/line/column position. */
  onLspHover?: (args: {
    file: string;
    line: number;
    column: number;
  }) => Promise<{ contents: string; range?: import("../types.js").LspLocation["range"] }>;
  /** S15 — LSP: workspace-wide symbol search. */
  onLspWorkspaceSymbols?: (args: {
    query: string;
    limit?: number;
  }) => Promise<{ symbols: import("../types.js").LspSymbol[] }>;
  /** S15 — LSP: enumerate live language servers managed by this runtime. */
  onLspListServers?: () => Promise<{
    servers: Array<{ name: string; state: string; pid?: number }>;
  }>;
  /** S15 — LSP: force-stop a single named language server. */
  onLspShutdownServer?: (args: { name: string }) => Promise<{ stopped: boolean }>;

  /** S16 — WebFetch: HTTP GET with truncation + content normalization. */
  onWebFetch?: (args: {
    url: string;
    max_bytes?: number;
    timeout_ms?: number;
  }) => Promise<import("../types.js").WebFetchResult>;
  /** S16 — WebSearch: provider-abstracted search returning canonical results. */
  onWebSearch?: (args: {
    query: string;
    limit?: number;
    country?: string;
    language?: string;
  }) => Promise<{
    provider: string;
    results: import("../types.js").WebSearchResult[];
  }>;
};
