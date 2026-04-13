import { OutputGuard, type StdoutLike } from "../output-guard.js";
import type { SessionStore } from "../session-store.js";
import type {
  ThinkingLevel,
  PermissionMode,
  Rule,
  RuleSource,
  ResumeStrategy,
  ResumeResult,
  InterruptedTurnReport,
  PlanSummary,
  PlanRollbackResult,
  TaskCounts,
  TaskRecord,
  TaskStatus,
} from "../types.js";
import type { ModelRecord } from "../model-resolver.js";
import type { SkillRegistry } from "../skills/registry.js";
import type { SkillSource, SkillSummary } from "../skills/types.js";
import { substituteArguments } from "../skills/substitute.js";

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

export type RpcHandler = (args: Record<string, unknown>, ctx: RpcContext) => Promise<unknown>;

const NOT_IMPLEMENTED = new Set<string>();

function requireGraphHook(hook: unknown, name: string): asserts hook is (...args: never[]) => Promise<void> {
  if (typeof hook !== "function") {
    throw new Error(`RPC command "${name}" requires the runtime to supply a graph-turn hook`);
  }
}

/**
 * S08 — walk the thread's entries newest-first and return the last
 * `compaction` entry, or null if none. `SessionStore.entries` returns
 * oldest-first; we reverse-iterate without building a new array.
 */
function findLastCompactionEntry(
  store: SessionStore,
  threadId: string,
): import("../types.js").SessionEntry | null {
  const entries = store.entries(threadId);
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i];
    if (e && e.kind === "compaction") return e;
  }
  return null;
}

export function createRpcHandlers(): Record<string, RpcHandler> {
  return {
    async get_commands() {
      return Object.keys(createRpcHandlers()).sort();
    },

    // ---- session index queries ----
    async list_sessions(_args, ctx) {
      return ctx.sessionStore.list();
    },
    async get_state(_args, ctx) {
      if (!ctx.currentSessionId) return null;
      return ctx.sessionStore.get(ctx.currentSessionId);
    },
    async get_messages(_args, ctx) {
      if (!ctx.currentSessionId) return [];
      return ctx.sessionStore.entries(ctx.currentSessionId);
    },
    async get_session_stats(_args, ctx) {
      if (!ctx.currentSessionId) return null;
      const meta = ctx.sessionStore.get(ctx.currentSessionId);
      if (!meta) return null;
      const entries = ctx.sessionStore.entries(ctx.currentSessionId);
      return {
        id: meta.id,
        name: meta.name,
        message_count: meta.message_count,
        entry_count: entries.length,
        created_at: meta.created_at,
        updated_at: meta.updated_at,
        model: meta.model,
      };
    },
    async get_fork_entries(_args, ctx) {
      if (!ctx.currentSessionId) return [];
      // Forkable entries = every message/compaction entry on the current thread.
      return ctx.sessionStore
        .entries(ctx.currentSessionId)
        .filter((e) => e.kind === "message" || e.kind === "compaction" || e.kind === "label");
    },

    // ---- session mutation ----
    async new_session(args, ctx) {
      const cwd = typeof args.cwd === "string" ? args.cwd : process.cwd();
      const model = ctx.currentModel ? `${ctx.currentModel.provider}/${ctx.currentModel.id}` : "unset";
      const firstUserMessage = typeof args.firstUserMessage === "string" ? args.firstUserMessage : undefined;
      const meta = ctx.sessionStore.create({
        cwd,
        model,
        ...(firstUserMessage !== undefined ? { firstUserMessage } : {}),
      });
      ctx.currentSessionId = meta.id;
      ctx.onSessionChange?.(meta.id);
      return meta;
    },
    async switch_session(args, ctx) {
      const id = String(args.session_id ?? "");
      const meta = ctx.sessionStore.get(id);
      if (!meta) throw new Error(`session "${id}" not found`);
      ctx.currentSessionId = id;
      ctx.onSessionChange?.(id);
      return meta;
    },
    async set_session_name(args, ctx) {
      if (!ctx.currentSessionId) throw new Error("no active session");
      const name = String(args.name ?? "").trim();
      if (!name) throw new Error('"name" is required');
      return ctx.sessionStore.update(ctx.currentSessionId, { name });
    },

    // ---- model / thinking ----
    async get_available_models(_args, ctx) {
      return ctx.modelRegistry;
    },
    async set_model(args, ctx) {
      const provider = typeof args.provider === "string" ? args.provider : undefined;
      const modelId = typeof args.model_id === "string" ? args.model_id : undefined;
      if (!provider || !modelId) throw new Error('"provider" and "model_id" are required');
      const match = ctx.modelRegistry.find((m) => m.provider === provider && m.id === modelId);
      if (!match) throw new Error(`unknown model: ${provider}/${modelId}`);
      ctx.currentModel = { provider, id: modelId };
      ctx.emitEvent?.({ type: "state_change", field: "model", value: `${provider}/${modelId}` });
      return { provider, id: modelId };
    },
    async set_thinking_level(args, ctx) {
      const level = args.level;
      const allowed: ThinkingLevel[] = ["off", "minimal", "low", "medium", "high", "xhigh"];
      if (typeof level !== "string" || !(allowed as string[]).includes(level)) {
        throw new Error(`invalid thinking level: ${String(level)}`);
      }
      ctx.currentThinking = level as ThinkingLevel;
      ctx.emitEvent?.({ type: "state_change", field: "thinking_level", value: level });
      return level;
    },

    // ---- toggles ----
    async set_auto_compaction(args, ctx) {
      ctx.autoCompaction = Boolean(args.enabled);
      ctx.emitEvent?.({ type: "state_change", field: "auto_compaction", value: ctx.autoCompaction });
      return ctx.autoCompaction;
    },
    async set_auto_retry(args, ctx) {
      ctx.autoRetry = Boolean(args.enabled);
      ctx.emitEvent?.({ type: "state_change", field: "auto_retry", value: ctx.autoRetry });
      return ctx.autoRetry;
    },

    // ---- tree ops ----
    async fork(args, ctx) {
      const sessionId = String(args.session_id ?? ctx.currentSessionId ?? "");
      const entryId = String(args.entry_id ?? "");
      if (!sessionId || !entryId) throw new Error('"session_id" and "entry_id" required');
      const result = ctx.sessionStore.branch(sessionId, entryId);
      ctx.currentSessionId = result.new_thread_id;
      ctx.onSessionChange?.(result.new_thread_id);
      return { new_thread_id: result.new_thread_id };
    },

    // ---- graph-turn commands (require caller-supplied hooks) ----
    async prompt(args, ctx) {
      requireGraphHook(ctx.onPrompt, "prompt");
      const text = typeof args.text === "string" ? args.text : "";
      const images = Array.isArray(args.images) ? (args.images as unknown[]) : undefined;
      const streaming_behavior =
        args.streaming_behavior === "steer" || args.streaming_behavior === "follow_up"
          ? (args.streaming_behavior as "steer" | "follow_up")
          : undefined;
      await ctx.onPrompt({
        text,
        ...(images !== undefined ? { images } : {}),
        ...(streaming_behavior !== undefined ? { streaming_behavior } : {}),
      });
      return { accepted: true };
    },
    async steer(args, ctx) {
      requireGraphHook(ctx.onSteer, "steer");
      const text = typeof args.text === "string" ? args.text : "";
      await ctx.onSteer(text);
      return { accepted: true };
    },
    async follow_up(args, ctx) {
      requireGraphHook(ctx.onFollowUp, "follow_up");
      const text = typeof args.text === "string" ? args.text : "";
      await ctx.onFollowUp(text);
      return { accepted: true };
    },
    async abort(_args, ctx) {
      requireGraphHook(ctx.onAbort, "abort");
      await ctx.onAbort();
      return { aborted: true };
    },
    async abort_bash(_args, ctx) {
      requireGraphHook(ctx.onAbortBash, "abort_bash");
      await ctx.onAbortBash();
      return { aborted: true };
    },
    async compact(args, ctx) {
      requireGraphHook(ctx.onCompact, "compact");
      const custom = typeof args.custom_instructions === "string" ? args.custom_instructions : undefined;
      await ctx.onCompact(custom);
      // S08 — extended return shape: surface the most recent compaction
      // entry's restored files + escalation level when a session is active.
      const threadId = ctx.currentSessionId;
      const last = threadId ? findLastCompactionEntry(ctx.sessionStore, threadId) : null;
      return {
        compacted: true,
        thread_id: threadId ?? null,
        summary: last?.payload.summary ?? null,
        restored_files: (last?.payload.restored_files as unknown) ?? [],
        escalation_level: (last?.payload.escalation_level as number | undefined) ?? 0,
      };
    },
    // S08 — lightweight inspector for UIs / hook scripts. Returns the most
    // recent compaction entry's metadata plus a truncated summary preview.
    async get_compaction_status(args, ctx) {
      const threadId = (typeof args.thread_id === "string" && args.thread_id.length > 0)
        ? args.thread_id
        : ctx.currentSessionId;
      if (!threadId) {
        return {
          last_compaction_at: null,
          summary_preview: null,
          escalation_level: 0,
          restore_files_count: 0,
        };
      }
      const last = findLastCompactionEntry(ctx.sessionStore, threadId);
      if (!last) {
        return {
          last_compaction_at: null,
          summary_preview: null,
          escalation_level: 0,
          restore_files_count: 0,
        };
      }
      const summary = typeof last.payload.summary === "string" ? last.payload.summary : "";
      const restored = Array.isArray(last.payload.restored_files)
        ? (last.payload.restored_files as unknown[]).length
        : 0;
      const level = typeof last.payload.escalation_level === "number"
        ? last.payload.escalation_level
        : 0;
      return {
        last_compaction_at: last.created_at,
        summary_preview: summary.slice(0, 200),
        escalation_level: level,
        restore_files_count: restored,
      };
    },
    // S02 — explicit rollback of the current (or named) turn's ledger.
    async rollback_turn(args, ctx) {
      requireGraphHook(ctx.onRollbackTurn, "rollback_turn");
      const payload: { agent_id?: string; turn_index?: number; reason?: string } = {};
      if (typeof args.agent_id === "string") payload.agent_id = args.agent_id;
      if (typeof args.turn_index === "number") payload.turn_index = args.turn_index;
      if (typeof args.reason === "string") payload.reason = args.reason;
      return ctx.onRollbackTurn(payload);
    },
    // S04 — background bash task introspection.
    async bash_task_list(args, ctx) {
      requireGraphHook(ctx.onBashTaskList, "bash_task_list");
      const payload: { agent_id?: string; state?: "running" | "finished" } = {};
      if (typeof args.agent_id === "string") payload.agent_id = args.agent_id;
      if (args.state === "running" || args.state === "finished") payload.state = args.state;
      return ctx.onBashTaskList(payload);
    },
    async bash_task_get(args, ctx) {
      requireGraphHook(ctx.onBashTaskGet, "bash_task_get");
      const task_id = typeof args.task_id === "string" ? args.task_id : "";
      if (!task_id) throw new Error('"task_id" is required');
      return ctx.onBashTaskGet({ task_id });
    },
    async bash_task_kill(args, ctx) {
      requireGraphHook(ctx.onBashTaskKill, "bash_task_kill");
      const task_id = typeof args.task_id === "string" ? args.task_id : "";
      if (!task_id) throw new Error('"task_id" is required');
      const payload: { task_id: string; signal?: "SIGTERM" | "SIGKILL" } = { task_id };
      if (args.signal === "SIGTERM" || args.signal === "SIGKILL") payload.signal = args.signal;
      return ctx.onBashTaskKill(payload);
    },
    // S19-minimal — MCP bridge introspection.
    async mcp_list_servers(_args, ctx) {
      requireGraphHook(ctx.onMcpListServers, "mcp_list_servers");
      return ctx.onMcpListServers();
    },
    async mcp_list_tools(args, ctx) {
      requireGraphHook(ctx.onMcpListTools, "mcp_list_tools");
      const server = typeof args.server === "string" ? args.server : "";
      if (!server) throw new Error('"server" is required');
      return ctx.onMcpListTools({ server });
    },
    async mcp_list_resources(args, ctx) {
      requireGraphHook(ctx.onMcpListResources, "mcp_list_resources");
      const server = typeof args.server === "string" ? args.server : "";
      if (!server) throw new Error('"server" is required');
      return ctx.onMcpListResources({ server });
    },
    async mcp_read_resource(args, ctx) {
      requireGraphHook(ctx.onMcpReadResource, "mcp_read_resource");
      const server = typeof args.server === "string" ? args.server : "";
      const uri = typeof args.uri === "string" ? args.uri : "";
      if (!server) throw new Error('"server" is required');
      if (!uri) throw new Error('"uri" is required');
      return ctx.onMcpReadResource({ server, uri });
    },
    async mcp_list_prompts(args, ctx) {
      requireGraphHook(ctx.onMcpListPrompts, "mcp_list_prompts");
      const server = typeof args.server === "string" ? args.server : "";
      if (!server) throw new Error('"server" is required');
      return ctx.onMcpListPrompts({ server });
    },
    async mcp_get_prompt(args, ctx) {
      requireGraphHook(ctx.onMcpGetPrompt, "mcp_get_prompt");
      const server = typeof args.server === "string" ? args.server : "";
      const name = typeof args.name === "string" ? args.name : "";
      if (!server) throw new Error('"server" is required');
      if (!name) throw new Error('"name" is required');
      const payload: { server: string; name: string; arguments?: Record<string, unknown> } = {
        server,
        name,
      };
      if (args.arguments && typeof args.arguments === "object") {
        payload.arguments = args.arguments as Record<string, unknown>;
      }
      return ctx.onMcpGetPrompt(payload);
    },
    // Slice D — resolve a previously emitted elicitation prompt.
    async mcp_elicitation_resolve(args, ctx) {
      requireGraphHook(ctx.onMcpElicitationResolve, "mcp_elicitation_resolve");
      const prompt_id = typeof args.prompt_id === "string" ? args.prompt_id : "";
      if (!prompt_id) throw new Error('"prompt_id" is required');
      // `response` is forwarded verbatim to the server. Callers may pass any
      // JSON-serializable value (object, array, string, number, null).
      return ctx.onMcpElicitationResolve({ prompt_id, response: args.response });
    },
    // S18 — tool-search RPC (routes to deferred-tool registry).
    async tool_search(args, ctx) {
      requireGraphHook(ctx.onToolSearch, "tool_search");
      const query = typeof args.query === "string" ? args.query : "";
      if (!query) throw new Error('"query" is required');
      const payload: { query: string; max_results?: number } = { query };
      if (typeof args.max_results === "number" && Number.isFinite(args.max_results)) {
        payload.max_results = Math.max(1, Math.min(25, Math.floor(args.max_results)));
      }
      return ctx.onToolSearch(payload);
    },
    // S17 — cursor-based tail of a background bash task.
    async monitor_bash_task(args, ctx) {
      requireGraphHook(ctx.onMonitorBashTask, "monitor_bash_task");
      const task_id = typeof args.task_id === "string" ? args.task_id : "";
      if (!task_id) throw new Error('"task_id" is required');
      const payload: {
        task_id: string;
        cursor?: number;
        follow?: boolean;
        timeout_ms?: number;
        max_bytes?: number;
      } = { task_id };
      if (typeof args.cursor === "number" && Number.isFinite(args.cursor)) {
        payload.cursor = Math.max(0, Math.floor(args.cursor));
      }
      if (typeof args.follow === "boolean") payload.follow = args.follow;
      if (typeof args.timeout_ms === "number" && Number.isFinite(args.timeout_ms)) {
        payload.timeout_ms = Math.max(0, Math.min(30_000, Math.floor(args.timeout_ms)));
      }
      if (typeof args.max_bytes === "number" && Number.isFinite(args.max_bytes)) {
        payload.max_bytes = Math.max(1, Math.floor(args.max_bytes));
      }
      return ctx.onMonitorBashTask(payload);
    },

    // ---------------------------------------------------- S05 — permissions
    async set_permission_mode(args, ctx) {
      requireGraphHook(ctx.onSetPermissionMode, "set_permission_mode");
      const mode = args.mode;
      const allowed: PermissionMode[] = ["auto", "interactive", "plan", "deny", "allow"];
      if (typeof mode !== "string" || !(allowed as string[]).includes(mode)) {
        throw new Error(`invalid permission mode: ${String(mode)}`);
      }
      return ctx.onSetPermissionMode({ mode: mode as PermissionMode });
    },
    async set_permission_rule(args, ctx) {
      requireGraphHook(ctx.onSetPermissionRule, "set_permission_rule");
      if (typeof args.rule !== "object" || args.rule === null) {
        throw new Error('"rule" is required (object)');
      }
      const scope = args.scope === "local" ? "local" : "local";
      return ctx.onSetPermissionRule({
        rule: args.rule as Omit<Rule, "id" | "source"> & { id?: string },
        scope,
      });
    },
    async delete_permission_rule(args, ctx) {
      requireGraphHook(ctx.onDeletePermissionRule, "delete_permission_rule");
      const rule_id = typeof args.rule_id === "string" ? args.rule_id : "";
      if (!rule_id) throw new Error('"rule_id" is required');
      const scope = args.scope === "local" ? "local" : "local";
      return ctx.onDeletePermissionRule({ rule_id, scope });
    },
    async list_permission_rules(args, ctx) {
      requireGraphHook(ctx.onListPermissionRules, "list_permission_rules");
      const scope =
        args.scope === "cli" || args.scope === "local" || args.scope === "project" ||
        args.scope === "user" || args.scope === "managed" || args.scope === "builtin"
          ? (args.scope as RuleSource)
          : undefined;
      return ctx.onListPermissionRules(scope !== undefined ? { scope } : {});
    },
    // ----------------------------------------------------------- S06 hooks
    async list_hooks(args, ctx) {
      // Unwired → empty list. Lets UIs probe for hooks without requiring
      // the runtime to always construct a hooks engine.
      if (typeof ctx.onListHooks !== "function") return { hooks: [] };
      const event = typeof args.event === "string" ? args.event : undefined;
      return ctx.onListHooks(event !== undefined ? { event } : {});
    },

    // ----------------------------------------------------------- S07 skills
    async list_skills(args, ctx) {
      if (!ctx.skillRegistry) return { skills: [] };
      const scopeArg = args.scope;
      const scope =
        scopeArg === "bundled" ||
        scopeArg === "user" ||
        scopeArg === "project" ||
        scopeArg === "all"
          ? (scopeArg as SkillSource | "all")
          : "all";
      const includeInactive = args.include_inactive === true;
      const cwd = typeof args.cwd === "string" ? args.cwd : ctx.runtimeCwd ?? process.cwd();
      const role = ctx.agentRole ?? "root";
      const all = ctx.skillRegistry.listAll();
      const activeSet = new Set(
        ctx.skillRegistry.activeFor({ cwd, agent_role: role }).map((s) => s.name),
      );
      const mapped: SkillSummary[] = all
        .filter((s) => scope === "all" || s.source === scope)
        .map((s) => {
          const active = activeSet.has(s.name);
          const summary: SkillSummary = {
            name: s.name,
            description: s.frontmatter.description,
            source: s.source,
            active,
          };
          if (s.frontmatter.whenToUse !== undefined) summary.whenToUse = s.frontmatter.whenToUse;
          if (s.frontmatter.paths !== undefined) summary.paths = [...s.frontmatter.paths];
          if (s.frontmatter.allowedRoles !== undefined) summary.allowedRoles = [...s.frontmatter.allowedRoles];
          if (s.frontmatter.arguments !== undefined) summary.arguments = s.frontmatter.arguments.map((a) => ({ ...a }));
          if (s.frontmatter.swarmTopology !== undefined) summary.swarmTopology = { ...s.frontmatter.swarmTopology };
          return summary;
        })
        .filter((s) => includeInactive || s.active);
      return { skills: mapped };
    },

    async invoke_skill(args, ctx) {
      if (!ctx.skillRegistry) throw new Error("skill registry not configured");
      const name = typeof args.name === "string" ? args.name : "";
      if (!name) throw new Error('"name" is required');
      const skill = ctx.skillRegistry.get(name);
      if (!skill) throw new Error(`skill not found: ${name}`);
      const role = ctx.agentRole ?? "root";
      const roles = skill.frontmatter.allowedRoles;
      if (roles && roles.length > 0 && !roles.includes(role)) {
        throw new Error(`skill "${name}" not available for role ${role}`);
      }
      const provided: Record<string, string> = {};
      if (args.args && typeof args.args === "object") {
        for (const [k, v] of Object.entries(args.args as Record<string, unknown>)) {
          if (typeof v === "string") provided[k] = v;
          else provided[k] = String(v);
        }
      }
      const sub = substituteArguments(skill.body_markdown, skill.frontmatter.arguments, provided);
      if (sub.missing_required.length > 0) {
        throw new Error(`missing required args: ${sub.missing_required.join(", ")}`);
      }
      return { content: sub.substituted };
    },

    // ----------------------------------------------------------- S09 resume
    async resume(args, ctx) {
      requireGraphHook(ctx.onResume, "resume");
      const strategy = args.strategy;
      if (strategy !== "retry_tool" && strategy !== "abandon_tool" && strategy !== "inspect") {
        throw new Error(`invalid resume strategy: ${String(strategy)}`);
      }
      const payload: { thread_id?: string; strategy: ResumeStrategy } = { strategy };
      if (typeof args.thread_id === "string") payload.thread_id = args.thread_id;
      return ctx.onResume(payload);
    },
    async list_interrupted_turns(_args, ctx) {
      const reports: InterruptedTurnReport[] = ctx.sessionStore.detectInterruptedTurns({});
      return { reports };
    },
    async list_queue(args, ctx) {
      const threadId = typeof args.thread_id === "string" ? args.thread_id : ctx.currentSessionId;
      if (!threadId) return { steering: [], follow_up: [] };
      const which = args.queue === "steering" || args.queue === "follow_up" || args.queue === "both"
        ? args.queue
        : "both";
      const out: { steering?: unknown; follow_up?: unknown } = {};
      if (which === "steering" || which === "both") {
        out.steering = ctx.sessionStore.getActiveQueue(threadId, "steering");
      }
      if (which === "follow_up" || which === "both") {
        out.follow_up = ctx.sessionStore.getActiveQueue(threadId, "follow_up");
      }
      return out;
    },
    async clear_queue(args, ctx) {
      requireGraphHook(ctx.onClearQueue, "clear_queue");
      const queue = args.queue;
      if (queue !== "steering" && queue !== "follow_up") {
        throw new Error('"queue" must be "steering" or "follow_up"');
      }
      return ctx.onClearQueue({ queue });
    },

    // ---------------------------------------------------------- S10 plan mode
    async enter_plan_mode(args, ctx) {
      requireGraphHook(ctx.onEnterPlanMode, "enter_plan_mode");
      const payload: { plan_description?: string } = {};
      if (typeof args.plan_description === "string") {
        payload.plan_description = args.plan_description;
      }
      return ctx.onEnterPlanMode(payload);
    },
    async exit_plan_mode(args, ctx) {
      requireGraphHook(ctx.onExitPlanMode, "exit_plan_mode");
      const approved = args.approved === true;
      const payload: { approved: boolean; plan_summary?: string } = { approved };
      if (typeof args.plan_summary === "string") {
        payload.plan_summary = args.plan_summary;
      }
      return ctx.onExitPlanMode(payload);
    },
    async rollback_plan(args, ctx) {
      requireGraphHook(ctx.onRollbackPlan, "rollback_plan");
      const payload: { plan_id?: string; reason?: string } = {};
      if (typeof args.plan_id === "string") payload.plan_id = args.plan_id;
      if (typeof args.reason === "string") payload.reason = args.reason;
      return ctx.onRollbackPlan(payload);
    },
    async list_plans(args, ctx) {
      const threadId = typeof args.thread_id === "string" ? args.thread_id : ctx.currentSessionId;
      if (!threadId) return { plans: [] };
      const statusFilter =
        typeof args.status === "string" ? (args.status as string) : undefined;
      const entries = ctx.sessionStore.entries(threadId);
      // Build plan snapshots keyed by plan_id from plan_mode_start entries;
      // walk subsequent entries for status transitions.
      const plans = new Map<string, PlanSummary>();
      for (const e of entries) {
        if (e.kind === "plan_mode_start") {
          const p = e.payload as Record<string, unknown>;
          const plan_id = typeof p.plan_id === "string" ? p.plan_id : "";
          if (!plan_id) continue;
          plans.set(plan_id, {
            plan_id,
            status: "drafting",
            agent_id: typeof p.agent_id === "string" ? p.agent_id : "",
            created_at: e.created_at,
            ...(typeof p.plan_file_path === "string"
              ? { plan_file_path: p.plan_file_path }
              : {}),
          });
        } else if (e.kind === "plan_mode_end") {
          const p = e.payload as Record<string, unknown>;
          const plan_id = typeof p.plan_id === "string" ? p.plan_id : "";
          const target = plans.get(plan_id);
          if (!target) continue;
          const approved = p.approved === true;
          target.status = approved ? "approved" : "aborted";
          if (approved) target.approved_at = e.created_at;
        } else if (e.kind === "plan_rollback") {
          const p = e.payload as Record<string, unknown>;
          const plan_id = typeof p.plan_id === "string" ? p.plan_id : "";
          const target = plans.get(plan_id);
          if (!target) continue;
          target.status = "rolled_back";
          target.rolled_back_at = e.created_at;
        }
      }
      const out = Array.from(plans.values());
      return {
        plans: statusFilter ? out.filter((p) => p.status === statusFilter) : out,
      };
    },
    async get_plan(args, ctx) {
      const plan_id = typeof args.plan_id === "string" ? args.plan_id : "";
      if (!plan_id) throw new Error('"plan_id" is required');
      const threadId = typeof args.thread_id === "string" ? args.thread_id : ctx.currentSessionId;
      if (!threadId) throw new Error("no active session");
      const entries = ctx.sessionStore.entries(threadId);
      const start = entries.find(
        (e) =>
          e.kind === "plan_mode_start" &&
          (e.payload as Record<string, unknown>).plan_id === plan_id,
      );
      if (!start) {
        return { plan_id, metadata: null, body: null, found: false };
      }
      const startPayload = start.payload as Record<string, unknown>;
      const planPath =
        typeof startPayload.plan_file_path === "string"
          ? startPayload.plan_file_path
          : null;
      let body: string | null = null;
      let metadata: Record<string, unknown> | null = null;
      if (planPath) {
        const { readPlanFile } = await import("../plan-mode/plan-file.js");
        const parsed = await readPlanFile(planPath);
        if (parsed) {
          body = parsed.body;
          metadata = parsed.metadata as unknown as Record<string, unknown>;
        }
      }
      return {
        plan_id,
        metadata,
        body,
        plan_file_path: planPath,
        start_entry: start,
        found: true,
      };
    },

    // ------------------------------------------------------------ S11 tasks
    async task_create(args, ctx) {
      requireGraphHook(ctx.onTaskCreate, "task_create");
      const title = typeof args.title === "string" ? args.title : "";
      const payload: {
        title: string;
        description?: string;
        priority?: "low" | "normal" | "high";
        depends_on?: string[];
        assignee_agent_id?: string;
        metadata?: Record<string, unknown>;
      } = { title };
      if (typeof args.description === "string") payload.description = args.description;
      if (args.priority === "low" || args.priority === "normal" || args.priority === "high") {
        payload.priority = args.priority;
      }
      if (Array.isArray(args.depends_on)) {
        payload.depends_on = (args.depends_on as unknown[]).filter(
          (v): v is string => typeof v === "string",
        );
      }
      if (typeof args.assignee_agent_id === "string") payload.assignee_agent_id = args.assignee_agent_id;
      if (typeof args.metadata === "object" && args.metadata !== null) {
        payload.metadata = args.metadata as Record<string, unknown>;
      }
      return ctx.onTaskCreate(payload);
    },
    async task_update(args, ctx) {
      requireGraphHook(ctx.onTaskUpdate, "task_update");
      const task_id = typeof args.task_id === "string" ? args.task_id : "";
      if (!task_id) throw new Error('"task_id" is required');
      const payload: {
        task_id: string;
        status?: TaskStatus;
        title?: string;
        description?: string;
        priority?: "low" | "normal" | "high";
        metadata_patch?: Record<string, unknown>;
      } = { task_id };
      if (typeof args.status === "string") payload.status = args.status as TaskStatus;
      if (typeof args.title === "string") payload.title = args.title;
      if (typeof args.description === "string") payload.description = args.description;
      if (args.priority === "low" || args.priority === "normal" || args.priority === "high") {
        payload.priority = args.priority;
      }
      if (typeof args.metadata_patch === "object" && args.metadata_patch !== null) {
        payload.metadata_patch = args.metadata_patch as Record<string, unknown>;
      }
      return ctx.onTaskUpdate(payload);
    },
    async task_list(args, ctx) {
      requireGraphHook(ctx.onTaskList, "task_list");
      const payload: {
        status?: TaskStatus | TaskStatus[];
        assignee_agent_id?: string;
        scope?: "mine" | "all";
        include_terminal?: boolean;
      } = {};
      if (typeof args.status === "string") payload.status = args.status as TaskStatus;
      if (Array.isArray(args.status)) {
        payload.status = (args.status as unknown[]).filter(
          (v): v is TaskStatus => typeof v === "string",
        );
      }
      if (typeof args.assignee_agent_id === "string") payload.assignee_agent_id = args.assignee_agent_id;
      if (args.scope === "mine" || args.scope === "all") payload.scope = args.scope;
      if (args.include_terminal === true) payload.include_terminal = true;
      return ctx.onTaskList(payload);
    },
    async task_get(args, ctx) {
      requireGraphHook(ctx.onTaskGet, "task_get");
      const task_id = typeof args.task_id === "string" ? args.task_id : "";
      if (!task_id) throw new Error('"task_id" is required');
      return ctx.onTaskGet({ task_id });
    },
    async task_stop(args, ctx) {
      requireGraphHook(ctx.onTaskStop, "task_stop");
      const task_id = typeof args.task_id === "string" ? args.task_id : "";
      if (!task_id) throw new Error('"task_id" is required');
      const payload: { task_id: string; reason?: string } = { task_id };
      if (typeof args.reason === "string") payload.reason = args.reason;
      return ctx.onTaskStop(payload);
    },

    // ---------------------------------------------------- S12-minimal subagents
    async spawn_subagent(args, ctx) {
      requireGraphHook(ctx.onSpawnSubagent, "spawn_subagent");
      return ctx.onSpawnSubagent(args);
    },
    async abort_subagent(args, ctx) {
      requireGraphHook(ctx.onAbortSubagent, "abort_subagent");
      const subagent_id = typeof args.subagent_id === "string" ? args.subagent_id : "";
      if (!subagent_id) throw new Error('"subagent_id" is required');
      const payload: { subagent_id: string; reason?: string } = { subagent_id };
      if (typeof args.reason === "string") payload.reason = args.reason;
      return ctx.onAbortSubagent(payload);
    },

    // --------------------------------------------------- S12-extended subagents
    async send_message(args, ctx) {
      requireGraphHook(ctx.onSendMessage, "send_message");
      const subagent_id = typeof args.subagent_id === "string" ? args.subagent_id : "";
      const message = typeof args.message === "string" ? args.message : "";
      if (!subagent_id) throw new Error('"subagent_id" is required');
      if (!message) throw new Error('"message" is required');
      const payload: {
        subagent_id: string;
        message: string;
        wait?: boolean;
        timeout_ms?: number;
      } = { subagent_id, message };
      if (typeof args.wait === "boolean") payload.wait = args.wait;
      if (typeof args.timeout_ms === "number") payload.timeout_ms = args.timeout_ms;
      return ctx.onSendMessage(payload);
    },
    async wait_subagent(args, ctx) {
      requireGraphHook(ctx.onWaitSubagent, "wait_subagent");
      const subagent_id = typeof args.subagent_id === "string" ? args.subagent_id : "";
      if (!subagent_id) throw new Error('"subagent_id" is required');
      const payload: { subagent_id: string; timeout_ms?: number } = { subagent_id };
      if (typeof args.timeout_ms === "number") payload.timeout_ms = args.timeout_ms;
      return ctx.onWaitSubagent(payload);
    },
    async list_subagents(args, ctx) {
      requireGraphHook(ctx.onListSubagents, "list_subagents");
      const scope = args.scope === "lineage" || args.scope === "direct" ? args.scope : undefined;
      const payload: { scope?: "direct" | "lineage" } = {};
      if (scope) payload.scope = scope;
      return ctx.onListSubagents(payload);
    },
    async prune_subagent(args, ctx) {
      requireGraphHook(ctx.onPruneSubagent, "prune_subagent");
      const subagent_id = typeof args.subagent_id === "string" ? args.subagent_id : "";
      if (!subagent_id) throw new Error('"subagent_id" is required');
      const payload: { subagent_id: string; remove_worktree?: boolean } = { subagent_id };
      if (typeof args.remove_worktree === "boolean") payload.remove_worktree = args.remove_worktree;
      return ctx.onPruneSubagent(payload);
    },
    async get_subagent(args, ctx) {
      requireGraphHook(ctx.onGetSubagent, "get_subagent");
      const subagent_id = typeof args.subagent_id === "string" ? args.subagent_id : "";
      if (!subagent_id) throw new Error('"subagent_id" is required');
      return ctx.onGetSubagent({ subagent_id });
    },
    async resume_subagent(args, ctx) {
      requireGraphHook(ctx.onResumeSubagent, "resume_subagent");
      const subagent_id = typeof args.subagent_id === "string" ? args.subagent_id : "";
      if (!subagent_id) throw new Error('"subagent_id" is required');
      return ctx.onResumeSubagent({ subagent_id });
    },

    // ----------------------------------------------------------- S13 swarm
    async run_swarm(args, ctx) {
      requireGraphHook(ctx.onRunSwarm, "run_swarm");
      // Light envelope normalization. The runtime owns full validation.
      const topology = args.topology;
      if (
        topology !== "fan_out" &&
        topology !== "sequential" &&
        topology !== "race" &&
        topology !== "debate"
      ) {
        throw new Error(`invalid topology: ${String(topology)}`);
      }
      if (!Array.isArray(args.tasks)) {
        throw new Error('"tasks" must be an array');
      }
      return ctx.onRunSwarm(args as unknown as import("../types.js").SwarmArgs);
    },

    // ----------------------------------------------------------- S14 coordinator
    async start_coordinator(args, ctx) {
      requireGraphHook(ctx.onStartCoordinator, "start_coordinator");
      if (typeof args.brief !== "string" || args.brief.length === 0) {
        throw new Error('"brief" is required');
      }
      if (!Array.isArray(args.workers) || args.workers.length === 0) {
        throw new Error('"workers" must be a non-empty array');
      }
      return ctx.onStartCoordinator(args as unknown as import("../types.js").CoordinatorArgs);
    },
    async scratchpad_read(args, ctx) {
      requireGraphHook(ctx.onScratchpadRead, "scratchpad_read");
      const coordinator_id = typeof args.coordinator_id === "string" ? args.coordinator_id : "";
      if (!coordinator_id) throw new Error('"coordinator_id" is required');
      const payload: { coordinator_id: string; key?: string } = { coordinator_id };
      if (typeof args.key === "string") payload.key = args.key;
      return ctx.onScratchpadRead(payload);
    },
    async scratchpad_write(args, ctx) {
      requireGraphHook(ctx.onScratchpadWrite, "scratchpad_write");
      const coordinator_id = typeof args.coordinator_id === "string" ? args.coordinator_id : "";
      const key = typeof args.key === "string" ? args.key : "";
      const value = typeof args.value === "string" ? args.value : "";
      if (!coordinator_id) throw new Error('"coordinator_id" is required');
      if (!key) throw new Error('"key" is required');
      return ctx.onScratchpadWrite({ coordinator_id, key, value });
    },
    async scratchpad_append(args, ctx) {
      requireGraphHook(ctx.onScratchpadAppend, "scratchpad_append");
      const coordinator_id = typeof args.coordinator_id === "string" ? args.coordinator_id : "";
      const key = typeof args.key === "string" ? args.key : "";
      const value = typeof args.value === "string" ? args.value : "";
      if (!coordinator_id) throw new Error('"coordinator_id" is required');
      if (!key) throw new Error('"key" is required');
      return ctx.onScratchpadAppend({ coordinator_id, key, value });
    },
    async scratchpad_delete(args, ctx) {
      requireGraphHook(ctx.onScratchpadDelete, "scratchpad_delete");
      const coordinator_id = typeof args.coordinator_id === "string" ? args.coordinator_id : "";
      const key = typeof args.key === "string" ? args.key : "";
      if (!coordinator_id) throw new Error('"coordinator_id" is required');
      if (!key) throw new Error('"key" is required');
      return ctx.onScratchpadDelete({ coordinator_id, key });
    },
    async list_coordinator_workers(args, ctx) {
      requireGraphHook(ctx.onListCoordinatorWorkers, "list_coordinator_workers");
      const coordinator_id = typeof args.coordinator_id === "string" ? args.coordinator_id : "";
      if (!coordinator_id) throw new Error('"coordinator_id" is required');
      return ctx.onListCoordinatorWorkers({ coordinator_id });
    },

    async lsp_goto_definition(args, ctx) {
      requireGraphHook(ctx.onLspGotoDefinition, "lsp_goto_definition");
      const file = typeof args.file === "string" ? args.file : "";
      const line = typeof args.line === "number" ? args.line : NaN;
      const column = typeof args.column === "number" ? args.column : NaN;
      if (!file || !Number.isFinite(line) || !Number.isFinite(column)) {
        throw new Error('"file", "line", and "column" are required');
      }
      return ctx.onLspGotoDefinition({ file, line, column });
    },
    async lsp_find_references(args, ctx) {
      requireGraphHook(ctx.onLspFindReferences, "lsp_find_references");
      const file = typeof args.file === "string" ? args.file : "";
      const line = typeof args.line === "number" ? args.line : NaN;
      const column = typeof args.column === "number" ? args.column : NaN;
      if (!file || !Number.isFinite(line) || !Number.isFinite(column)) {
        throw new Error('"file", "line", and "column" are required');
      }
      const payload: {
        file: string;
        line: number;
        column: number;
        include_declaration?: boolean;
      } = { file, line, column };
      if (typeof args.include_declaration === "boolean") {
        payload.include_declaration = args.include_declaration;
      }
      return ctx.onLspFindReferences(payload);
    },
    async lsp_hover(args, ctx) {
      requireGraphHook(ctx.onLspHover, "lsp_hover");
      const file = typeof args.file === "string" ? args.file : "";
      const line = typeof args.line === "number" ? args.line : NaN;
      const column = typeof args.column === "number" ? args.column : NaN;
      if (!file || !Number.isFinite(line) || !Number.isFinite(column)) {
        throw new Error('"file", "line", and "column" are required');
      }
      return ctx.onLspHover({ file, line, column });
    },
    async lsp_workspace_symbols(args, ctx) {
      requireGraphHook(ctx.onLspWorkspaceSymbols, "lsp_workspace_symbols");
      const query = typeof args.query === "string" ? args.query : "";
      if (!query) throw new Error('"query" is required');
      const payload: { query: string; limit?: number } = { query };
      if (typeof args.limit === "number") payload.limit = args.limit;
      return ctx.onLspWorkspaceSymbols(payload);
    },
    async lsp_list_servers(_args, ctx) {
      requireGraphHook(ctx.onLspListServers, "lsp_list_servers");
      return ctx.onLspListServers();
    },
    async lsp_shutdown_server(args, ctx) {
      requireGraphHook(ctx.onLspShutdownServer, "lsp_shutdown_server");
      const name = typeof args.name === "string" ? args.name : "";
      if (!name) throw new Error('"name" is required');
      return ctx.onLspShutdownServer({ name });
    },

    async web_fetch(args, ctx) {
      requireGraphHook(ctx.onWebFetch, "web_fetch");
      const url = typeof args.url === "string" ? args.url : "";
      if (!url) throw new Error('"url" is required');
      const payload: { url: string; max_bytes?: number; timeout_ms?: number } = { url };
      if (typeof args.max_bytes === "number") payload.max_bytes = args.max_bytes;
      if (typeof args.timeout_ms === "number") payload.timeout_ms = args.timeout_ms;
      return ctx.onWebFetch(payload);
    },
    async web_search(args, ctx) {
      requireGraphHook(ctx.onWebSearch, "web_search");
      const query = typeof args.query === "string" ? args.query : "";
      if (!query) throw new Error('"query" is required');
      const payload: {
        query: string;
        limit?: number;
        country?: string;
        language?: string;
      } = { query };
      if (typeof args.limit === "number") payload.limit = args.limit;
      if (typeof args.country === "string") payload.country = args.country;
      if (typeof args.language === "string") payload.language = args.language;
      return ctx.onWebSearch(payload);
    },

    async permission_decide(args, ctx) {
      requireGraphHook(ctx.onPermissionDecide, "permission_decide");
      const prompt_id = typeof args.prompt_id === "string" ? args.prompt_id : "";
      if (!prompt_id) throw new Error('"prompt_id" is required');
      const effect = args.effect;
      if (effect !== "allow" && effect !== "deny" && effect !== "always_allow") {
        throw new Error(`invalid effect: ${String(effect)}`);
      }
      const payload: { prompt_id: string; effect: "allow" | "deny" | "always_allow"; reason?: string } = {
        prompt_id,
        effect,
      };
      if (typeof args.reason === "string") payload.reason = args.reason;
      return ctx.onPermissionDecide(payload);
    },
  };
}

export async function handleRpcLine(
  line: string,
  handlers: Record<string, RpcHandler>,
  ctx: RpcContext,
  guard: OutputGuard,
): Promise<void> {
  let envelope: RpcCommandEnvelope;
  try {
    envelope = JSON.parse(line) as RpcCommandEnvelope;
  } catch {
    guard.emit({ type: "response", command: "(unknown)", success: false, error: "invalid JSON" } as RpcResponse);
    return;
  }
  const cmdType = envelope.type;
  const handler = handlers[cmdType];
  if (!handler) {
    const resp: RpcResponse = {
      type: "response",
      command: cmdType,
      success: false,
      error: `unknown command: ${cmdType}`,
    };
    if (envelope.id !== undefined) resp.id = envelope.id;
    guard.emit(resp);
    return;
  }
  // Strip protocol-level fields before handing args to handler.
  const args: Record<string, unknown> = { ...envelope };
  delete args.type;
  delete args.id;
  try {
    const data = await handler(args, ctx);
    const resp: RpcResponse = {
      type: "response",
      command: cmdType,
      success: true,
    };
    if (envelope.id !== undefined) resp.id = envelope.id;
    if (data !== undefined) resp.data = data;
    guard.emit(resp);
  } catch (e) {
    const resp: RpcResponse = {
      type: "response",
      command: cmdType,
      success: false,
      error: (e as Error).message ?? String(e),
    };
    if (envelope.id !== undefined) resp.id = envelope.id;
    guard.emit(resp);
  }
  void NOT_IMPLEMENTED;
}

/**
 * Run the RPC server loop. Reads newline-delimited JSON commands from
 * `stdin`; writes responses and events as newline-delimited JSON to
 * `stdout`. Returns when stdin closes.
 */
export async function runRpcServer(opts: {
  stdin: AsyncIterable<string>;
  stdout: StdoutLike;
  ctx: RpcContext;
  handlers?: Record<string, RpcHandler>;
}): Promise<void> {
  const handlers = opts.handlers ?? createRpcHandlers();
  const guard = new OutputGuard({ target: opts.stdout, jsonLines: true });
  // Route ctx.emitEvent through the guard so handlers + graph-turn hooks can
  // publish events (turn_start, tool_update, queue_update, state_change, etc.).
  opts.ctx.emitEvent = (event: RpcEvent) => guard.emit(event);
  guard.emit({ type: "agent_start", session_id: opts.ctx.currentSessionId ?? "" });
  try {
    for await (const rawLine of opts.stdin) {
      const line = rawLine.trim();
      if (line.length === 0) continue;
      await handleRpcLine(line, handlers, opts.ctx, guard);
    }
  } finally {
    guard.emit({ type: "agent_end", session_id: opts.ctx.currentSessionId ?? "" });
    guard.close();
  }
}
