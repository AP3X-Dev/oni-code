import type { ONICheckpointer } from "@oni.bot/core";
import { humanMessage } from "@oni.bot/core/messages";
import { createHash, randomUUID } from "node:crypto";
import { resolve as pathResolve } from "node:path";
import {
  writePlanFile,
  updatePlanFileStatus,
} from "./plan-mode/plan-file.js";
import type {
  PlanRollbackResult,
  TaskCounts,
  TaskRecord,
  TaskStatus,
} from "./types.js";
import {
  applyUpdate,
  diffForUpdate,
  isNoop,
  isTerminal,
  normalizeCreateArgs,
  validateTransition,
  TaskValidationError,
} from "./tasks/task-record.js";
import { reconstructTaskState } from "./tasks/reconstruct.js";
import type { CodingAgentState } from "./state.js";
import type { RpcContext, RpcEvent } from "./modes/rpc.js";
import { translateEvent, type PregelStreamEvent } from "./modes/print.js";
import type { SessionStore } from "./session-store.js";
import { restartThreadForNextTurn } from "./thread-ops.js";
import type { makeTimer } from "./timing.js";
import type {
  InterruptedTurnReport,
  ResumeResult,
  ResumeStrategy,
  Settings,
  Skill,
  ThinkingLevel,
} from "./types.js";
import type { LoopDetector } from "./loop-detector.js";
import { createRollbackLedger, type RollbackLedger } from "./rollback-ledger.js";
import type { EvaluationContext, PermissionDecision } from "./types.js";
import type { HooksEngine, HookPayload } from "./hooks/index.js";
import type { SkillRegistry } from "./skills/registry.js";
import type { SystemPromptCache } from "./system-prompt-cache.js";
import {
  createBackgroundBashRegistry,
  type BackgroundBashRegistry,
  type BackgroundTask,
} from "./tools/background-bash-registry.js";
import { tmpdir } from "node:os";

/**
 * S04 — redact a `BackgroundTask` for transport over RPC. `rolling_output`
 * is a Buffer (not JSON-safe); collapse to `rolling_output_size` + retain
 * the tail as UTF-8 for preview. Full output lives in the temp file or
 * streams via `bash_output_chunk` events.
 */
function redactTaskForRpc(task: BackgroundTask): Record<string, unknown> {
  return {
    task_id: task.task_id,
    agent_id: task.agent_id,
    cmd: task.cmd,
    cwd: task.cwd,
    started_at: task.started_at,
    pid: task.pid ?? null,
    state: task.state,
    rolling_output_size: task.rolling_output.length,
    rolling_output_tail: task.rolling_output.toString("utf8"),
    temp_file_path: task.temp_file_path,
    output_seq: task.output_seq,
    exit_code: task.exit_code,
    exit_signal: task.exit_signal,
    error: task.error,
    finished_at: task.finished_at,
    duration_ms: task.duration_ms,
    truncated: task.truncated,
  };
}

export type AgentRole = "root" | "subagent" | "coordinator";

/**
 * Minimal shape of a compiled graph we need from outside the graph module.
 * Matches `compileCodingAgentGraph().compiled`.
 */
export interface CompiledGraphLike {
  stream: (
    input: Partial<CodingAgentState>,
    opts: { threadId: string; streamMode: "custom" },
  ) => AsyncIterable<PregelStreamEvent>;
}

export type QueuedItem = { id: string; text: string; enqueued_at?: number };

/**
 * Per-session runtime that holds queue state, an in-flight abort controller,
 * and exposes hook implementations to plug into RpcContext. Events flow via
 * the provided `emit` callback so the caller (RPC server, SDK) can fan them
 * out however it likes.
 */
export class AgentRuntime {
  private steering: QueuedItem[] = [];
  private followUp: QueuedItem[] = [];
  private turnIndex = 0;
  private counter = 0;
  /**
   * S09 — intra-turn checkpoint counter. Reset on every `prompt()`. The
   * `emitCheckpoint` callback increments this and writes a `checkpoint`
   * SessionEntry every `settings.checkpoint.every_n_tool_results`.
   */
  private _checkpointCounter = 0;
  /**
   * S09 — set true by `maybeDetectInterrupted` when a scan finds an orphan
   * tool_call in the active thread. Consumed by `resume()`; cleared when
   * resume succeeds or when `setThreadId` rebinds the runtime.
   */
  resumable = false;
  resumeReport: InterruptedTurnReport | null = null;
  private abortController: AbortController | null = null;
  private inFlight = false;
  /**
   * Currently active thread id. Mutable so that RPC `new_session`,
   * `switch_session`, and `fork` can rebind the runtime to a new Pregel
   * thread without reconstructing the entire graph. Starts at
   * `deps.threadId` and is updated via `setThreadId()`.
   */
  private activeThreadId: string;
  /**
   * Stable identifier for this runtime. Generated at construction via
   * `crypto.randomUUID()` unless a deterministic `agentIdProvider` is
   * injected. Stable across `setThreadId()` calls — thread id and agent id
   * are distinct concerns (thread = persistence key, agent = execution
   * identity).
   */
  private readonly _agentId: string;
  private readonly _agentRole: AgentRole;
  private readonly _parentAgentId: string | null;
  /**
   * S03 — set by `setThreadId()`, consumed by the next `prompt()`. When true,
   * the next turn's input state includes `file_freshness: {}` which the
   * `mergeFreshnessRecord` reducer treats as an explicit clear signal. This
   * orphans the departing thread's freshness tracks so an edit on the new
   * thread needs its own read_file (FR-4).
   */
  private _resetFreshnessNextTurn = false;

  constructor(
    private readonly deps: {
      compiled: CompiledGraphLike;
      threadId: string;
      emit: (event: RpcEvent) => void;
      /**
       * Per-session settings + skills injected into graph state on every turn.
       * Without these, state channels fall back to defaults and the live turn
       * cannot observe user-configured skills or settings.
       */
      settings?: Settings;
      skills?: readonly Skill[];
      /**
       * Optional session store. When provided together with a thread id, the
       * runtime persists a user-message entry before each turn so llm-call's
       * assistant-entry append has a valid parent. Without this, only
       * compaction writes entries and the tree has no user/assistant chain.
       */
      sessionStore?: SessionStore;
      /**
       * Optional checkpointer for resetting the Pregel execution pointer
       * between turns. Without this, a second `prompt()` on the same thread
       * yields no events because the saved checkpoint has nextNodes=[] (Item #2a).
       */
      checkpointer?: ONICheckpointer<CodingAgentState>;
      /**
       * Per-turn model override. Called at every `prompt()` — returning a
       * non-empty string injects `state.model` so llm-call/compaction route
       * to the current model. Used by RPC `set_model` (Item #3).
       */
      getModel?: () => string | undefined;
      /**
       * Per-turn thinking-level override. Same pattern as `getModel` — used
       * by RPC `set_thinking_level` (Item #3).
       */
      getThinking?: () => ThinkingLevel | undefined;
      /**
       * Called by `AgentRuntime.abortBash()` — typically wired to
       * `BashController.abortCurrent()` so the RPC `abort_bash` command
       * cancels the in-flight shell without aborting the whole turn (Item #4a).
       */
      onAbortBash?: () => void;
      /**
       * Called by `AgentRuntime.compactNow()` — typically wired in main.ts to
       * run `compact()` over the current message list. Without this hook the
       * RPC `compact` command and `set_auto_compaction(true)` have no
       * downstream consumer (Item #4 v2).
       */
      onCompact?: (customInstructions?: string) => Promise<void>;
      /**
       * Fires from `setThreadId()` so external state can follow the runtime
       * — most importantly, the shared `threadIdState` holder that graph
       * nodes read through `getThreadId` deps. Without this, execution
       * switches threads but persistence stays on the original.
       */
      onThreadIdChange?: (newThreadId: string) => void;
      /**
       * Shared signal ref. At each `prompt()`, the runtime writes its
       * abort controller's signal here; the graph's llm-call node reads it
       * and threads it into `driver.stream({ signal })` so
       * `runtime.abort()` cancels the upstream model call (Item #4c).
       */
      signalRef?: { signal: AbortSignal | undefined };
      /**
       * Optional per-turn timer (Item #8). The runtime instruments the
       * outer `turn` phase; node deps get the same instance so per-phase
       * marks share the sink/enabled state.
       */
      timer?: ReturnType<typeof makeTimer>;
      /**
       * S01 — role of this runtime. Defaults to "root". Subagent runtimes
       * set "subagent" at construction (S12); coordinators set "coordinator".
       */
      agentRole?: AgentRole;
      /**
       * S01 — lineage link. `null` for root agents. Set by subagent runtimes
       * in S12 to the parent's `agent_id`; threaded through state channels
       * from day one so S12 needs no schema change.
       */
      parentAgentId?: string | null;
      /**
       * S01 — deterministic id generator for tests. When omitted, the
       * runtime calls `crypto.randomUUID()`.
       */
      agentIdProvider?: () => string;
      /**
       * S01 — divergence detector instance. One per runtime; the runtime
       * calls `reset()` on `setThreadId()` (new thread = new window).
       */
      loopDetector?: LoopDetector;
      /**
       * S02 — rollback ledger. When omitted, a default-constructed ledger
       * is created using `settings.edit.max_ledger_bytes_per_file`.
       * Per-runtime instance; ledger entries are keyed by `agent_id` so
       * multiple AgentRuntimes never cross-contaminate.
       */
      rollbackLedger?: RollbackLedger;
      /**
       * S02 — project-root / default cwd for `test_command` execution when
       * `settings.edit.test_cwd` is null. Also forwarded into `runtime.cwd`
       * for consumers (rollback + test-command exec).
       */
      cwd?: string;
      /**
       * S04 — background bash task registry. When omitted, the runtime
       * constructs one from `settings.bash.*`. Per-runtime instance; tasks
       * are scoped by this runtime's `agent_id` so parallel subagent
       * runtimes never share tasks.
       */
      bashRegistry?: BackgroundBashRegistry;
      /**
       * S06 — lifecycle hooks dispatcher. When present, `prompt()` calls
       * `UserPromptSubmit` at entry (can veto the turn) and `TurnStart` /
       * `TurnEnd` around the graph invocation; the constructor fires
       * `SessionStart` (fire-and-forget); `destroy()` awaits `SessionEnd`.
       * Absent = no hook dispatch (legacy test path).
       */
      hooksEngine?: HooksEngine;
      /**
       * S07 — skill registry. When provided, the runtime exposes `setCwd()`
       * to re-discover skills on cwd change and re-emit `skills_reloaded`.
       * Absent = no skills integration at runtime layer (legacy path).
       */
      skillRegistry?: SkillRegistry;
      /**
       * S07 — system-prompt cache pointer so `setCwd()` can invalidate it.
       * Kept separate from `hooksEngine` etc. because the cache is an
       * implementation detail of the system-prompt-builder node; the
       * runtime simply knows to wipe it when the active skill set shifts.
       */
      systemPromptCache?: SystemPromptCache;
      /**
       * S09 — tool host, used by `resume({strategy:"retry_tool"})` to
       * re-invoke the orphan tool. Optional; absent = retry strategy errors
       * cleanly with a "not wired" message.
       */
      toolHost?: import("./tool-host.js").ToolHost;
      /**
       * S18 — deferred-tool registry. When provided alongside a `toolHost`,
       * the `onToolSearch` RPC hook is wired; `ToolSearch` can promote
       * deferred tools onto the live host.
       */
      deferredTools?: import("./tools/deferred-registry.js").DeferredToolRegistry;
      /**
       * S19-minimal — MCP bridge. When provided, `mcp_list_servers` and
       * `mcp_list_tools` RPC hooks are wired.
       */
      mcpBridge?: import("./mcp/bridge.js").McpBridge | import("./mcp/bridge.js").McpBridgeView;
      /**
       * S09 — permission manager, used by `resume({strategy:"retry_tool"})`
       * to re-run the S05 evaluate() gate fresh (OQ-3). When absent, retry
       * skips the gate (legacy tests).
       */
      permissionManager?: import("./permissions/manager.js").PermissionManager;
      /**
       * S12-minimal — factory that constructs a child AgentRuntime for a
       * spawned subagent. Lives in main.ts (or a test harness) so the
       * runtime doesn't import the graph module directly. Receives the
       * fully-validated `SubagentSpawnRequest` and must return a
       * constructed runtime + cleanup callback. When omitted,
       * `spawnSubagent` throws `ESUBAGENT_NOT_WIRED`.
       */
      subagentFactory?: (
        req: import("./subagent/spawn.js").SubagentSpawnRequest,
      ) => Promise<import("./subagent/spawn.js").SubagentFactoryResult>;
      /**
       * S12-minimal — list of tool names available on this runtime's ToolHost.
       * Used to validate that a subagent's `tool_allowlist` is a subset.
       * When absent, allowlist validation falls back to an empty set
       * (callers should wire this from `toolHost.list()`).
       */
      listParentTools?: () => readonly string[];
    },
  ) {
    this.activeThreadId = deps.threadId;
    this._agentId = deps.agentIdProvider?.() ?? randomUUID();
    this._agentRole = deps.agentRole ?? "root";
    this._parentAgentId = deps.parentAgentId ?? null;
    this._rollbackLedger =
      deps.rollbackLedger ??
      createRollbackLedger({
        maxBytesPerFile: deps.settings?.edit?.max_ledger_bytes_per_file,
      });
    this._bashRegistry =
      deps.bashRegistry ??
      createBackgroundBashRegistry({
        maxOutputBytes: deps.settings?.bash?.max_output_bytes ?? 256 * 1024,
        tempDir: tmpdir(),
        finishedRetentionSec: deps.settings?.bash?.finished_task_retention_sec ?? 600,
        preserveTempOnKill: deps.settings?.bash?.preserve_temp_on_kill ?? false,
        killGraceMs: deps.settings?.bash?.kill_grace_ms ?? 2000,
        // Forward all registry events (started/chunk/finished) through the
        // runtime's `emit`. Consumers see the same event stream that drives
        // the rest of the agent.
        emit: (event, payload) => {
          this.deps.emit({ type: event, ...(payload as Record<string, unknown>) });
        },
      });
    // Best-effort cleanup on process exit (NFR-2 belt-and-suspenders). Only
    // attach when the runtime owns its registry (i.e. not injected), to
    // avoid one beforeExit handler per test registering listeners on the
    // global process object.
    if (
      deps.bashRegistry === undefined &&
      typeof process !== "undefined" &&
      typeof process.once === "function"
    ) {
      const onExit = (): void => {
        void this._bashRegistry.shutdown();
      };
      process.once("beforeExit", onExit);
    }
    // S06 — fire SessionStart (observational; fire-and-forget so subprocess
    // spawn latency never blocks runtime construction). Any hook block is
    // logged by the engine but ignored (SessionStart is observation).
    if (deps.hooksEngine) {
      const payload = this._buildHookPayload("SessionStart");
      void deps.hooksEngine.run("SessionStart", payload).catch(() => {
        /* best-effort — engine surfaces errors via hook_error events */
      });
    }
    // S09 — rebuild durable queues + detect interrupted turn. Do this AFTER
    // ledger/registry construction so `emit` has a valid pipeline.
    this.rebuildQueuesFromStore(this.activeThreadId);
    this.maybeDetectInterrupted(this.activeThreadId);
    // S11 — rebuild active tasks map from the thread's append log.
    this._activeTasks = reconstructTaskState(
      this.deps.sessionStore,
      this.activeThreadId,
    );
    // S12b — scan for orphan subagent_spawn entries (crash-resume). Emits
    // `subagent_resumable` per orphan; populates `_resumableSubagents`.
    this._scanForResumableSubagents(this.activeThreadId);
  }

  /**
   * S06 — construct a common HookPayload from runtime state. Event-specific
   * fields are merged in at the call site.
   */
  private _buildHookPayload(event: HookPayload["event"]): HookPayload {
    return {
      event,
      agent_id: this._agentId,
      agent_role: this._agentRole,
      parent_agent_id: this._parentAgentId,
      session_id: this.activeThreadId,
      turn_index: this.turnIndex,
      cwd: this.cwd,
      timestamp: Date.now(),
    };
  }

  /** S02 — rollback ledger owned by this runtime. */
  private readonly _rollbackLedger: RollbackLedger;

  get rollbackLedger(): RollbackLedger {
    return this._rollbackLedger;
  }

  /**
   * S05 — pending permission prompts. Keyed by `prompt_id` (uuid). The
   * tool-executor parks on the promise; RPC `permission_decide` or
   * `abort()` / timeout resolves it. Scoped per-runtime so parallel
   * subagent runtimes (S12) have isolated prompt state.
   */
  private readonly _prompts: Map<
    string,
    {
      resolve: (d: PermissionDecision) => void;
      reject: (e: unknown) => void;
      timeout: ReturnType<typeof setTimeout>;
      agent_id: string;
      tool: string;
    }
  > = new Map();

  /** S04 — per-runtime background bash task registry. */
  private readonly _bashRegistry: BackgroundBashRegistry;

  get bashRegistry(): BackgroundBashRegistry {
    return this._bashRegistry;
  }

  /** S18 — deferred-tool registry. Present when wired via deps. */
  get deferredTools(): import("./tools/deferred-registry.js").DeferredToolRegistry | undefined {
    return this.deps.deferredTools;
  }

  /** S18 — live tool host. Present when wired via deps (used as ToolSearch promotion target). */
  get toolHost(): import("./tool-host.js").ToolHost | undefined {
    return this.deps.toolHost;
  }

  /** S19-minimal — MCP bridge. Present when wired via deps. */
  get mcpBridge(): import("./mcp/bridge.js").McpBridge | import("./mcp/bridge.js").McpBridgeView | undefined {
    return this.deps.mcpBridge;
  }

  /** S02 — working directory; default used by test_command when settings.edit.test_cwd is null. */
  get cwd(): string {
    return this._cwdOverride ?? this.deps.cwd ?? process.cwd();
  }

  /** S02 — true while a turn is streaming. Queried by RPC rollback_turn. */
  get isInFlight(): boolean {
    return this.inFlight;
  }

  /** S02 — last completed (or currently-running) turn index. */
  get turnCount(): number {
    return this.turnIndex;
  }

  /** S01 — stable agent id (generated at construction). */
  get agentId(): string {
    return this._agentId;
  }

  /** S01 — agent role for this runtime ("root" | "subagent" | "coordinator"). */
  get agentRole(): AgentRole {
    return this._agentRole;
  }

  /** S01 — parent agent's id (null for root runtimes). */
  get parentAgentId(): string | null {
    return this._parentAgentId;
  }

  /**
   * Current thread id. Read this instead of `deps.threadId` whenever a
   * thread-bound operation is about to fire so RPC session switches take
   * effect immediately.
   */
  get threadId(): string {
    return this.activeThreadId;
  }

  /**
   * Rebind the runtime to a new Pregel thread. Typically called from RPC
   * `new_session` / `switch_session` / `fork`. Resets per-turn state
   * (abort, queue, turn index) because those belong to the old thread's
   * execution context. Safe to call between turns; throws if called
   * mid-turn so callers don't silently lose state.
   */
  /**
   * S07 — rebind the runtime's working directory. Reloads the skill
   * registry (async; async errors are logged via emit), clears the
   * system-prompt cache, and emits `skills_reloaded` (from the registry
   * itself).
   *
   * Additive API; no existing S07 code calls this. Future slices or
   * interactive-mode UI can expose it. Exposed as a method so integration
   * tests can drive it directly.
   */
  async setCwd(newCwd: string): Promise<void> {
    // Mutate the cwd hook (`deps.cwd` is used by buildHookPayload and
    // elsewhere). Rebind via the mutable `_cwdOverride` so getter sees it.
    this._cwdOverride = newCwd;
    if (this.deps.skillRegistry) {
      try {
        await this.deps.skillRegistry.reload(newCwd);
      } catch (e) {
        this.deps.emit({
          type: "skill_load_error",
          reason: (e as Error).message,
          cwd: newCwd,
        });
      }
    }
    this.deps.systemPromptCache?.invalidate();
  }
  /**
   * S07 — override slot for `setCwd()`. Takes precedence over
   * `deps.cwd` when set (see `cwd` getter).
   */
  private _cwdOverride: string | undefined;

  setThreadId(next: string): void {
    if (this.inFlight) {
      throw new Error("cannot switch threadId while a turn is in flight — abort() or wait for turn_end first");
    }
    this.activeThreadId = next;
    this.steering = [];
    this.followUp = [];
    this.turnIndex = 0;
    // S01 — divergence detection is per-thread. A thread rebind is a fresh
    // execution context, so the sliding window must clear.
    this.deps.loopDetector?.reset();
    // S03 — queue a freshness-channel reset for the next prompt(). We
    // cannot write the channel directly from outside a graph turn; the
    // reducer interprets an empty `{}` payload as an explicit clear, so
    // `prompt()` injects that into the input state when this flag is set.
    this._resetFreshnessNextTurn = true;
    // Propagate so graph nodes (reading via `getThreadId`) and any shared
    // refs (e.g. main.ts's `threadIdState`) stay in sync with execution.
    this.deps.onThreadIdChange?.(next);
    // S09 — new thread = clean resumable state; then rebuild durable queues
    // and re-run interrupted-turn detection scoped to the new thread id.
    this.resumable = false;
    this.resumeReport = null;
    this._checkpointCounter = 0;
    this.rebuildQueuesFromStore(next);
    this.maybeDetectInterrupted(next);
    // S11 — rebuild active task map from the new thread's SessionStore
    // append log. Reset the emitted-counts dedupe so the next mutation
    // surfaces a counts event even if the new thread happens to land at
    // the same shape.
    this._activeTasks = reconstructTaskState(this.deps.sessionStore, next);
    this._lastEmittedCounts = null;
    // S12b — re-scan for orphan subagent_spawn entries on the new thread.
    // Drop any stale resumable slots bound to the previous thread so UIs
    // don't see cross-thread ghosts.
    for (const [id, slot] of this._resumableSubagents.entries()) {
      if (slot.parent_thread_id !== next) this._resumableSubagents.delete(id);
    }
    this._scanForResumableSubagents(next);
  }

  /**
   * S02 — explicit rollback. Defaults to `(this.agentId, this.turnIndex)`.
   * Throws if called mid-turn — the ledger is still under construction and
   * partial rollback is unsafe (PRP §Open Question 5). Emits one
   * `tool_rolled_back` event per restored file, persists one `rollback`
   * session entry.
   */
  async rollbackTurn(args: { agent_id?: string; turn_index?: number; reason?: string } = {}): Promise<{
    rolled_back_files: string[];
  }> {
    if (this.inFlight) {
      throw new Error(
        "rollback_turn: cannot run while a turn is in flight (abort() or wait for turn_end first)",
      );
    }
    const agentId = args.agent_id ?? this._agentId;
    const turnIndex = args.turn_index ?? this.turnIndex;
    const reason = args.reason ?? "explicit";

    const entries = this._rollbackLedger.entriesFor(agentId, turnIndex);
    const overCap = entries.filter((e) => e.over_cap);
    const restored = await this._rollbackLedger.replay(agentId, turnIndex);

    for (const path of restored) {
      this.deps.emit({
        type: "tool_rolled_back",
        agent_id: agentId,
        tool: "edit_file",
        path,
        reason,
      });
    }
    for (const e of overCap) {
      this.deps.emit({
        type: "tool_rolled_back",
        agent_id: agentId,
        tool: e.tool,
        path: e.path,
        reason,
        over_cap: true,
      });
    }

    if (this.deps.sessionStore) {
      try {
        this.deps.sessionStore.appendEntry({
          thread_id: this.activeThreadId,
          parent_id: this.deps.sessionStore.getLeaf(this.activeThreadId),
          kind: "rollback",
          payload: {
            agent_id: agentId,
            turn_index: turnIndex,
            reason,
            files: restored,
            ledger_size: entries.length,
          },
        });
      } catch {
        /* best-effort */
      }
    }

    // Consume the entries — rollback is not replayable.
    this._rollbackLedger.clear(agentId, turnIndex);

    return { rolled_back_files: restored };
  }

  private nextId(prefix: string): string {
    this.counter += 1;
    return `${prefix}-${this.counter}`;
  }

  private emitQueueUpdate(): void {
    this.deps.emit({
      type: "queue_update",
      steering: [...this.steering],
      follow_up: [...this.followUp],
    });
  }

  private drainQueues(): { prefix: string } {
    const parts: string[] = [];
    for (const s of this.steering) parts.push(s.text);
    for (const f of this.followUp) parts.push(f.text);
    const drainedSteering = this.steering.map((x) => x.id);
    const drainedFollowUp = this.followUp.map((x) => x.id);
    // S09 — persist drain entries BEFORE clearing in-memory so SessionStore
    // carries the exact item ids that were consumed this turn. Skipped when
    // durability disabled or no store.
    if (
      this.deps.settings?.queue_durability?.enabled !== false &&
      this.deps.sessionStore
    ) {
      if (drainedSteering.length > 0) {
        try {
          this.deps.sessionStore.appendEntry({
            thread_id: this.activeThreadId,
            parent_id: this.deps.sessionStore.getLeaf(this.activeThreadId),
            kind: "queue_drain",
            payload: {
              queue: "steering",
              drained_item_ids: drainedSteering,
              drained_at: Date.now(),
              turn_index: this.turnIndex,
              agent_id: this._agentId,
            },
          });
          this.deps.emit({
            type: "queue_drain_persisted",
            thread_id: this.activeThreadId,
            queue: "steering",
            drained_item_ids: drainedSteering,
            turn_index: this.turnIndex,
            agent_id: this._agentId,
          });
        } catch {
          /* best-effort */
        }
      }
      if (drainedFollowUp.length > 0) {
        try {
          this.deps.sessionStore.appendEntry({
            thread_id: this.activeThreadId,
            parent_id: this.deps.sessionStore.getLeaf(this.activeThreadId),
            kind: "queue_drain",
            payload: {
              queue: "follow_up",
              drained_item_ids: drainedFollowUp,
              drained_at: Date.now(),
              turn_index: this.turnIndex,
              agent_id: this._agentId,
            },
          });
          this.deps.emit({
            type: "queue_drain_persisted",
            thread_id: this.activeThreadId,
            queue: "follow_up",
            drained_item_ids: drainedFollowUp,
            turn_index: this.turnIndex,
            agent_id: this._agentId,
          });
        } catch {
          /* best-effort */
        }
      }
    }
    this.steering = [];
    this.followUp = [];
    if (parts.length > 0) this.emitQueueUpdate();
    return { prefix: parts.length > 0 ? parts.join("\n") + "\n" : "" };
  }

  /**
   * S09 — rebuild in-memory steering / follow_up queues from SessionStore.
   * Called from the constructor and `setThreadId`. No-op when durability is
   * disabled. Emits `queue_update` when either queue has content so UIs
   * re-rendered with the restored state.
   */
  private rebuildQueuesFromStore(threadId: string): void {
    if (this.deps.settings?.queue_durability?.enabled === false) return;
    if (!this.deps.sessionStore) return;
    try {
      this.steering = this.deps.sessionStore.getActiveQueue(threadId, "steering");
      this.followUp = this.deps.sessionStore.getActiveQueue(threadId, "follow_up");
    } catch {
      this.steering = [];
      this.followUp = [];
    }
    if (this.steering.length > 0 || this.followUp.length > 0) {
      this.emitQueueUpdate();
    }
  }

  /**
   * S09 — on construction / setThreadId, run `detectInterruptedTurns`
   * scoped to `threadId`. First report wins; stashed on the runtime so the
   * `resume` RPC can consume it.
   */
  private maybeDetectInterrupted(threadId: string): void {
    if (this.deps.settings?.checkpoint?.detection_on_startup === false) return;
    if (!this.deps.sessionStore) return;
    try {
      const reports = this.deps.sessionStore.detectInterruptedTurns({ thread_id: threadId });
      if (reports.length === 0) return;
      this.resumable = true;
      this.resumeReport = reports[0]!;
      this.deps.emit({
        type: "thread_resumable",
        thread_id: threadId,
        report: reports[0]!,
      });
    } catch {
      /* best-effort */
    }
  }

  /** Start a graph turn with the given user text. Events stream via deps.emit. */
  async prompt(args: { text: string }): Promise<void> {
    if (this.inFlight) {
      // If a turn is already running, treat prompt as a follow-up.
      this.followUp.push({ id: this.nextId("f"), text: args.text });
      this.emitQueueUpdate();
      return;
    }
    // S06 — UserPromptSubmit runs BEFORE anything else. If any hook vetos
    // (exit 2 or JSON {block:true}), the turn never starts: emit a
    // `prompt_rejected_by_hook` event and return cleanly. No turn_start /
    // turn_end are dispatched — the turn did not begin.
    if (this.deps.hooksEngine) {
      const submitPayload: HookPayload = {
        ...this._buildHookPayload("UserPromptSubmit"),
        text: args.text,
      };
      const submitResult = await this.deps.hooksEngine.run(
        "UserPromptSubmit",
        submitPayload,
      );
      if (!submitResult.allowed) {
        this.deps.emit({
          type: "prompt_rejected_by_hook",
          agent_id: this._agentId,
          reason: submitResult.blockers[0]?.reason ?? "blocked",
        });
        return;
      }
    }
    this.inFlight = true;
    this.abortController = new AbortController();
    // S09 — reset per-turn checkpoint counter so `every_n_tool_results`
    // cycles fresh each turn.
    this._checkpointCounter = 0;
    const stopTurnTimer = this.deps.timer?.start("turn");
    // S02 — clear the previous turn's ledger unless the user opted in to
    // retain it. Default `preserve_ledger_turns === 0` = clear on next turn.
    const preserve = this.deps.settings?.edit?.preserve_ledger_turns ?? 0;
    if (preserve === 0 && this.turnIndex > 0) {
      this._rollbackLedger.clear(this._agentId, this.turnIndex);
    }
    // S01 — reset divergence window at the start of every user-facing turn.
    // A turn may iterate through many llm_call / tool_executor cycles; the
    // detector must span the whole turn so inner-loop divergence is caught,
    // but a fresh user prompt is a fresh task and gets a clean window.
    this.deps.loopDetector?.reset();
    // Publish the per-turn signal so llm-call can thread it into driver.stream()
    // (Item #4c). The ref is cleared in the finally block below.
    if (this.deps.signalRef) this.deps.signalRef.signal = this.abortController.signal;
    const { prefix } = this.drainQueues();
    const merged = prefix + args.text;

    this.turnIndex += 1;
    this.deps.emit({ type: "turn_start", turn_index: this.turnIndex });
    // S06 — TurnStart is observational. We still await it so hooks that
    // publish side-effects (via stdout `emit`) fire before the graph runs.
    // Blockers are logged by the engine but ignored at this stage (the PRP
    // is explicit: TurnStart is observation, not veto).
    if (this.deps.hooksEngine) {
      const turnStartPayload: HookPayload = {
        ...this._buildHookPayload("TurnStart"),
        text: args.text,
      };
      await this.deps.hooksEngine
        .run("TurnStart", turnStartPayload)
        .catch(() => {
          /* best-effort — engine surfaces errors via hook_error events */
        });
    }

    // Reset the Pregel execution pointer if the prior turn already reached END
    // (saved as nextNodes=[]). Without this, the second turn yields no events.
    if (this.deps.checkpointer) {
      try {
        await restartThreadForNextTurn(this.deps.checkpointer, this.activeThreadId);
      } catch {
        /* best-effort */
      }
    }

    // Persist the user message as a session entry — parent is the current
    // leaf (null for the first turn, the last assistant entry otherwise).
    // Best-effort; storage failures must not fail the turn.
    if (this.deps.sessionStore) {
      try {
        this.deps.sessionStore.appendEntry({
          thread_id: this.activeThreadId,
          parent_id: this.deps.sessionStore.getLeaf(this.activeThreadId),
          kind: "message",
          payload: { role: "user", content: merged },
        });
      } catch {
        /* best-effort */
      }
    }

    let stopReason = "end_turn";
    // S01 — track whether the turn ended via the halt path. Sticky so the
    // trailing turn_end event reports stop_reason="halted".
    let halted = false;
    // S02 — capture the halt reason so unrecoverable_error gets its own
    // turn_end.stop_reason value (existing S01 mapping stays for turn_cap /
    // loop_detected).
    let haltReason: string | null = null;
    try {
      const input: Partial<CodingAgentState> = {
        messages: [humanMessage(merged)],
        // S01 — inject swarm state channels every turn. Stable across
        // threads/turns but written every prompt so late-bound subagent
        // runtimes (S12) don't need graph recompilation.
        agent_id: this._agentId,
        agent_role: this._agentRole,
        parent_agent_id: this._parentAgentId,
        // S08 — escalation counter resets on every turn start. A new
        // user-facing turn is a fresh task — prior-turn escalation state
        // must not leak into this turn's overflow decisions.
        compact_escalation_level: 0,
      };
      // S03 — per-thread freshness reset. `setThreadId` sets a flag; we
      // consume it here by writing an empty `file_freshness` map that the
      // merge-reducer recognizes as an explicit clear.
      if (this._resetFreshnessNextTurn) {
        input.file_freshness = {};
        this._resetFreshnessNextTurn = false;
      }
      if (this.deps.settings !== undefined) input.settings = this.deps.settings;
      if (this.deps.skills !== undefined) input.skills = [...this.deps.skills];
      const model = this.deps.getModel?.();
      if (typeof model === "string" && model.length > 0) input.model = model;
      const thinking = this.deps.getThinking?.();
      if (typeof thinking === "string" && thinking.length > 0) input.thinking_level = thinking;
      for await (const raw of this.deps.compiled.stream(
        input,
        { threadId: this.activeThreadId, streamMode: "custom" },
      )) {
        if (this.abortController?.signal.aborted) break;
        const mapped = translateEvent(raw);
        if (!mapped) continue;
        if (mapped.type === "message_end" && typeof mapped.stop_reason === "string") {
          stopReason = mapped.stop_reason;
        }
        if (mapped.type === "turn_halted") {
          halted = true;
          if (typeof mapped.reason === "string") haltReason = mapped.reason;
        }
        this.deps.emit(mapped as RpcEvent);
      }
    } finally {
      this.inFlight = false;
      this.abortController = null;
      if (this.deps.signalRef) this.deps.signalRef.signal = undefined;
      stopTurnTimer?.();
      // S01 — halt_reason on the final turn_end event takes precedence over
      // the driver-reported stop_reason so external consumers can
      // distinguish "model finished naturally" from "runtime aborted the turn".
      // S02 — unrecoverable_error gets its own stop_reason so consumers can
      // distinguish "loop / cap halt" (S01) from "tool taxonomy halt" (S02).
      const finalStopReason = halted
        ? haltReason === "unrecoverable_error"
          ? "unrecoverable_error"
          : "halted"
        : stopReason;
      this.deps.emit({
        type: "turn_end",
        turn_index: this.turnIndex,
        stop_reason: finalStopReason,
      });
      // S06 — TurnEnd fires after the turn_end event so downstream listeners
      // see the turn_end before any hook-emitted side-effects. Observational;
      // any hook block is logged but ignored (turn already ended).
      if (this.deps.hooksEngine) {
        const turnEndPayload: HookPayload = {
          ...this._buildHookPayload("TurnEnd"),
          stop_reason: finalStopReason,
        };
        try {
          await this.deps.hooksEngine.run("TurnEnd", turnEndPayload);
        } catch {
          /* best-effort — engine surfaces errors via hook_error events */
        }
      }
    }
  }

  steer(text: string): void {
    const item: QueuedItem = { id: this.nextId("s"), text, enqueued_at: Date.now() };
    this._persistEnqueue("steering", item);
    this.steering.push(item);
    this.emitQueueUpdate();
  }

  followUpMsg(text: string): void {
    const item: QueuedItem = { id: this.nextId("f"), text, enqueued_at: Date.now() };
    this._persistEnqueue("follow_up", item);
    this.followUp.push(item);
    this.emitQueueUpdate();
  }

  /**
   * S09 — write a `queue_enqueue` SessionEntry + emit
   * `queue_enqueue_persisted`. Best-effort: disk errors are swallowed so a
   * storage hiccup never drops the user-visible message. Respects the
   * `queue_durability.enabled` escape hatch.
   */
  private _persistEnqueue(queue: "steering" | "follow_up", item: QueuedItem): void {
    if (this.deps.settings?.queue_durability?.enabled === false) return;
    if (!this.deps.sessionStore) return;
    try {
      this.deps.sessionStore.appendEntry({
        thread_id: this.activeThreadId,
        parent_id: this.deps.sessionStore.getLeaf(this.activeThreadId),
        kind: "queue_enqueue",
        payload: {
          queue,
          item_id: item.id,
          text: item.text,
          enqueued_at: item.enqueued_at ?? Date.now(),
          agent_id: this._agentId,
        },
      });
      this.deps.emit({
        type: "queue_enqueue_persisted",
        thread_id: this.activeThreadId,
        queue,
        item_id: item.id,
        agent_id: this._agentId,
      });
    } catch {
      /* best-effort — in-memory queue still accurate */
    }
  }

  /**
   * S09 — clear the named queue by writing a synthetic drain entry for every
   * active item (without consuming into a prompt). Used by the `clear_queue`
   * RPC. Returns the cleared ids for the response.
   */
  clearQueue(queue: "steering" | "follow_up"): string[] {
    const arr = queue === "steering" ? this.steering : this.followUp;
    const ids = arr.map((x) => x.id);
    if (
      ids.length > 0 &&
      this.deps.settings?.queue_durability?.enabled !== false &&
      this.deps.sessionStore
    ) {
      try {
        this.deps.sessionStore.appendEntry({
          thread_id: this.activeThreadId,
          parent_id: this.deps.sessionStore.getLeaf(this.activeThreadId),
          kind: "queue_drain",
          payload: {
            queue,
            drained_item_ids: ids,
            drained_at: Date.now(),
            turn_index: this.turnIndex,
            agent_id: this._agentId,
          },
        });
        this.deps.emit({
          type: "queue_drain_persisted",
          thread_id: this.activeThreadId,
          queue,
          drained_item_ids: ids,
          turn_index: this.turnIndex,
          agent_id: this._agentId,
        });
      } catch {
        /* best-effort */
      }
    }
    if (queue === "steering") this.steering = [];
    else this.followUp = [];
    this.emitQueueUpdate();
    return ids;
  }

  abort(): void {
    this._isAborted = true;
    if (this.abortController && !this.abortController.signal.aborted) {
      this.abortController.abort();
    }
    // S05 — reject pending permission prompts owned by THIS runtime's
    // agent_id. Sibling subagents' prompts are untouched (scope invariant).
    for (const [id, p] of this._prompts.entries()) {
      if (p.agent_id !== this._agentId) continue;
      clearTimeout(p.timeout);
      this._prompts.delete(id);
      this.deps.emit({
        type: "permission_denied",
        agent_id: p.agent_id,
        tool: p.tool,
        reason: "aborted",
      });
      p.resolve({ effect: "deny", reason: "aborted", source: "prompt" });
    }
    // S04 — kill this agent's background bash tasks AFTER firing the abort
    // signal so graceful handlers get a chance to notice. Sibling subagents'
    // tasks are untouched (scope enforced by agent_id filter in registry).
    void this._bashRegistry.killByAgent(this._agentId);
    // S11 — cancel subagent in_progress tasks when the setting is on. The
    // method is async and fire-and-forget from abort() because abort's
    // contract is synchronous in spirit (RPC abort returns immediately);
    // cancellation side-effects land shortly after.
    if (this.deps.settings?.tasks?.cancel_subagent_tasks_on_parent_abort !== false) {
      void this._cancelSubagentTasksOnAbort();
    }
    // S12-minimal — propagate abort to every registered direct-child
    // subagent. Fire-and-forget to keep abort() synchronous in spirit;
    // each subagent's runtime cascades its own abort internally.
    for (const [id, handle] of this._subagents.entries()) {
      // Skip already-terminal handles (idempotent).
      const st = handle.meta.status;
      if (st === "completed" || st === "failed" || st === "aborted") continue;
      try {
        handle.runtime.abort();
      } catch {
        /* best-effort */
      }
      void handle.markTerminal("aborted", "parent_abort");
      void id; // silence unused
    }
    // S13 — fire any registered abort listeners (used by `runSwarm` so
    // mid-swarm aborts propagate even when the abort fires DURING a
    // worker spawn — i.e. before the worker handle is in `_subagents`).
    for (const fn of this._abortListeners) {
      try { fn(); } catch { /* */ }
    }
  }

  /** S13 — register a callback fired on every `runtime.abort()`. Returns an unsubscribe fn. */
  registerAbortListener(fn: () => void): () => void {
    this._abortListeners.add(fn);
    return () => { this._abortListeners.delete(fn); };
  }
  /** S13 — true after any `runtime.abort()` call this lifetime. */
  get isAborted(): boolean { return this._isAborted; }
  private _isAborted = false;
  private readonly _abortListeners: Set<() => void> = new Set();

  /**
   * S05 — register a pending permission prompt and await its resolution.
   * Called by the tool-executor on a `prompt` decision. Fails closed to
   * `deny` on timeout. Emits `permission_timeout` when the timer fires.
   */
  awaitPrompt(
    promptId: string,
    ctx: EvaluationContext,
    timeoutMs: number,
  ): Promise<PermissionDecision> {
    return new Promise<PermissionDecision>((resolve, reject) => {
      const timeout = setTimeout(() => {
        this._prompts.delete(promptId);
        this.deps.emit({
          type: "permission_timeout",
          prompt_id: promptId,
          agent_id: ctx.agent_id,
          tool: ctx.tool,
        });
        resolve({ effect: "deny", reason: "prompt_timeout", source: "prompt" });
      }, timeoutMs);
      this._prompts.set(promptId, {
        resolve,
        reject,
        timeout,
        agent_id: ctx.agent_id,
        tool: ctx.tool,
      });
    });
  }

  /**
   * S05 — resolve a pending prompt. Called by the RPC `permission_decide`
   * handler. Returns true if the prompt existed, false otherwise.
   * `effect` is one of "allow" / "deny" / "always_allow". For
   * "always_allow", the tool-executor persists a sticky rule and treats
   * as allow.
   */
  resolvePermissionPrompt(
    promptId: string,
    effect: "allow" | "deny" | "always_allow",
    reason?: string,
  ): boolean {
    const pending = this._prompts.get(promptId);
    if (!pending) return false;
    clearTimeout(pending.timeout);
    this._prompts.delete(promptId);
    if (effect === "always_allow") {
      pending.resolve({
        effect: "allow",
        reason: reason ?? "always_allow",
        source: "prompt",
      });
    } else {
      pending.resolve({
        effect,
        reason: reason ?? `user_${effect}`,
        source: "prompt",
      });
    }
    return true;
  }

  /** Count of pending permission prompts (test introspection). */
  get pendingPromptCount(): number {
    return this._prompts.size;
  }

  /**
   * S04 — best-effort shutdown of this runtime's background-task registry.
   * Kills all tasks owned by this `agent_id`, unlinks their temp files.
   * Idempotent. Call on session destruction / RPC disconnect.
   */
  async destroy(): Promise<void> {
    // S05 — reject all pending permission prompts on teardown.
    for (const [id, p] of this._prompts.entries()) {
      clearTimeout(p.timeout);
      this._prompts.delete(id);
      p.resolve({ effect: "deny", reason: "runtime_destroyed", source: "prompt" });
    }
    // S06 — SessionEnd is awaited so hooks that persist session state (log
    // flushes, external cleanup) complete before the runtime goes away.
    // Observational; any hook block is logged but ignored.
    if (this.deps.hooksEngine) {
      try {
        await this.deps.hooksEngine.run(
          "SessionEnd",
          this._buildHookPayload("SessionEnd"),
        );
      } catch {
        /* best-effort */
      }
    }
    await this._bashRegistry.shutdown();
  }

  /**
   * Cancel the currently-running bash command (if any). Does NOT abort the
   * turn — only kills the shell child. Wired from the RPC `abort_bash`
   * command (Item #4a).
   */
  abortBash(): void {
    this.deps.onAbortBash?.();
  }

  /**
   * Manually trigger a compaction (RPC `compact` command — Item #4 v2).
   * Delegates to the caller-supplied `onCompact` hook; throws if no hook is
   * wired so RPC surfaces a clear "not implemented" error instead of a silent
   * no-op. Safe to call between turns.
   */
  async compactNow(customInstructions?: string): Promise<void> {
    if (!this.deps.onCompact) {
      throw new Error("compact: runtime has no onCompact hook wired");
    }
    await this.deps.onCompact(customInstructions);
  }

  get queueSnapshot(): { steering: QueuedItem[]; follow_up: QueuedItem[] } {
    return { steering: [...this.steering], follow_up: [...this.followUp] };
  }

  // -------------------------------------------------------------- S09 checkpoint --

  /**
   * S09 — callback wired into `tool-executor` deps. Called after each tool
   * result merges into state. Respects `settings.checkpoint.enabled` and
   * `settings.checkpoint.every_n_tool_results`. Persists one `checkpoint`
   * SessionEntry + emits `checkpoint_written`.
   *
   * `messages_length` is the post-merge messages array length; `turn_index`
   * is `state.turn_count`; `last_tool_call_id` is the tool_call.id that just
   * ran.
   */
  emitCheckpoint(info: {
    turn_index: number;
    agent_id: string;
    last_tool_call_id: string | null;
    messages_length: number;
    state_subset?: {
      turn_count: number;
      compact_escalation_level: number;
      skill_depth: number;
      halt_reason: string | null;
      aborted: boolean;
    };
  }): void {
    const cp = this.deps.settings?.checkpoint;
    if (cp?.enabled === false) return;
    const every = Math.max(1, cp?.every_n_tool_results ?? 1);
    this._checkpointCounter += 1;
    if (this._checkpointCounter % every !== 0) return;
    const state_hash = computeStateHash({
      messages_length: info.messages_length,
      turn_count: info.state_subset?.turn_count ?? info.turn_index,
      compact_escalation_level: info.state_subset?.compact_escalation_level ?? 0,
      skill_depth: info.state_subset?.skill_depth ?? 0,
      halt_reason: info.state_subset?.halt_reason ?? null,
      aborted: info.state_subset?.aborted ?? false,
    });
    if (this.deps.sessionStore) {
      try {
        this.deps.sessionStore.appendEntry({
          thread_id: this.activeThreadId,
          parent_id: this.deps.sessionStore.getLeaf(this.activeThreadId),
          kind: "checkpoint",
          payload: {
            turn_index: info.turn_index,
            agent_id: info.agent_id,
            last_tool_call_id: info.last_tool_call_id,
            messages_since_turn_start: info.messages_length,
            state_hash,
            created_at: Date.now(),
          },
        });
      } catch {
        /* best-effort — checkpoint is advisory, never fatal */
      }
    }
    this.deps.emit({
      type: "checkpoint_written",
      thread_id: this.activeThreadId,
      turn_index: info.turn_index,
      tool_call_id: info.last_tool_call_id,
      agent_id: info.agent_id,
    });
  }

  // --------------------------------------------------------------- S10 plan mode --

  /**
   * S10 — previous permission mode stashed at `enterPlanMode` so `exitPlanMode`
   * can restore it. Null when not in plan mode.
   */
  private _previousPermissionMode: import("./types.js").PermissionMode | null = null;
  /** S10 — currently-active plan id (runtime-scoped). Null when not in plan mode. */
  private _activePlanId: string | null = null;

  get activePlanId(): string | null {
    return this._activePlanId;
  }

  /**
   * S10 — resolve the plan file path (relative to cwd if not absolute).
   */
  private _planFilePath(): string {
    const rel = this.deps.settings?.plan_mode?.plan_file_path ?? ".oni/plan.md";
    return pathResolve(this.cwd, rel);
  }

  /**
   * S10 — enter plan mode. Switches the permission manager to `plan`, writes
   * a fresh plan file at `<cwd>/<plan_file_path>`, appends a
   * `plan_mode_start` SessionEntry, and emits `plan_mode_entered`. Idempotent
   * in the EPLAN_ALREADY_ACTIVE sense: a second call throws a recoverable
   * error (no state change).
   */
  async enterPlanMode(args: {
    plan_description?: string;
  } = {}): Promise<{
    plan_id: string;
    previous_mode: import("./types.js").PermissionMode;
    plan_file_path: string;
  }> {
    if (this._activePlanId !== null) {
      const err = new Error(
        `EPLAN_ALREADY_ACTIVE: plan ${this._activePlanId} is already active`,
      );
      this.deps.emit({
        type: "plan_mode_already_active",
        agent_id: this._agentId,
        plan_id: this._activePlanId,
      });
      throw err;
    }
    const pm = this.deps.permissionManager;
    if (!pm) {
      throw new Error("enterPlanMode: runtime has no permissionManager wired");
    }
    const previousMode = pm.getMode();
    const planId = randomUUID();
    const planPath = this._planFilePath();
    const createdAt = new Date().toISOString();
    try {
      await writePlanFile(planPath, {
        plan_id: planId,
        agent_id: this._agentId,
        thread_id: this.activeThreadId,
        cwd: this.cwd,
        created_at: createdAt,
        status: "drafting",
      });
    } catch (e) {
      throw new Error(`enterPlanMode: failed to write plan file: ${(e as Error).message}`);
    }
    // Flip mode AFTER the plan file is on disk so a failed write doesn't leave
    // the runtime in plan mode without a plan file.
    pm.setMode("plan");
    this._previousPermissionMode = previousMode;
    this._activePlanId = planId;
    if (this.deps.sessionStore) {
      try {
        this.deps.sessionStore.appendEntry({
          thread_id: this.activeThreadId,
          parent_id: this.deps.sessionStore.getLeaf(this.activeThreadId),
          kind: "plan_mode_start",
          payload: {
            agent_id: this._agentId,
            plan_id: planId,
            previous_mode: previousMode,
            cwd: this.cwd,
            created_at: createdAt,
            plan_file_path: planPath,
            ...(args.plan_description !== undefined
              ? { plan_description: args.plan_description }
              : {}),
          },
        });
      } catch {
        /* best-effort */
      }
    }
    this.deps.emit({
      type: "plan_mode_entered",
      agent_id: this._agentId,
      plan_id: planId,
      previous_mode: previousMode,
      cwd: this.cwd,
      plan_file_path: planPath,
    });
    return { plan_id: planId, previous_mode: previousMode, plan_file_path: planPath };
  }

  /**
   * S10 — exit plan mode. Restores the previous permission mode, appends a
   * `plan_mode_end` SessionEntry, and (when approved + auto_checkpoint_on_exit)
   * appends a `checkpoint` SessionEntry tagged `role: "plan_execute_anchor"`
   * for later rollback.
   */
  async exitPlanMode(args: {
    approved: boolean;
    plan_summary?: string;
  }): Promise<{
    plan_id: string;
    approved: boolean;
    new_mode: import("./types.js").PermissionMode;
  }> {
    if (this._activePlanId === null) {
      throw new Error("EPLAN_NOT_ACTIVE: no active plan mode");
    }
    const pm = this.deps.permissionManager;
    if (!pm) {
      throw new Error("exitPlanMode: runtime has no permissionManager wired");
    }
    const planId = this._activePlanId;
    const previous = this._previousPermissionMode ?? "interactive";
    pm.setMode(previous);
    const approved = args.approved === true;
    const planPath = this._planFilePath();
    try {
      await updatePlanFileStatus(planPath, approved ? "approved" : "aborted");
    } catch {
      /* best-effort — file may have been deleted externally */
    }
    if (this.deps.sessionStore) {
      try {
        this.deps.sessionStore.appendEntry({
          thread_id: this.activeThreadId,
          parent_id: this.deps.sessionStore.getLeaf(this.activeThreadId),
          kind: "plan_mode_end",
          payload: {
            agent_id: this._agentId,
            plan_id: planId,
            approved,
            new_mode: previous,
            ...(args.plan_summary !== undefined ? { reason: args.plan_summary } : {}),
          },
        });
      } catch {
        /* best-effort */
      }
      // Anchor checkpoint on approved exit for future rollback_plan.
      if (approved && this.deps.settings?.plan_mode?.auto_checkpoint_on_exit !== false) {
        try {
          this.deps.sessionStore.appendEntry({
            thread_id: this.activeThreadId,
            parent_id: this.deps.sessionStore.getLeaf(this.activeThreadId),
            kind: "checkpoint",
            payload: {
              role: "plan_execute_anchor",
              plan_id: planId,
              agent_id: this._agentId,
              created_at: Date.now(),
            },
          });
        } catch {
          /* best-effort */
        }
      }
    }
    this._previousPermissionMode = null;
    this._activePlanId = null;
    this.deps.emit({
      type: "plan_mode_exited",
      agent_id: this._agentId,
      plan_id: planId,
      approved,
      new_mode: previous,
      ...(approved ? { plan_file_path: planPath } : {}),
    });
    // S11 — opt-in plan → tasks bridge. Runs AFTER plan_mode_end + anchor
    // checkpoint so the order of SessionEntries is well-defined
    // (plan_mode_end, checkpoint, then one task_create per step).
    if (
      approved &&
      this.deps.settings?.tasks?.enabled !== false &&
      this.deps.settings?.tasks?.auto_complete_on_plan_execute === true
    ) {
      try {
        const { createTasksFromPlanSteps } = await import(
          "./tasks/plan-bridge.js"
        );
        const result = await createTasksFromPlanSteps({
          runtime: this,
          planFilePath: planPath,
          callerAgentId: this._agentId,
        });
        if (result.errors.length > 0) {
          this.deps.emit({
            type: "task_plan_bridge_error",
            plan_id: planId,
            errors: result.errors,
          });
        }
      } catch (e) {
        this.deps.emit({
          type: "task_plan_bridge_error",
          plan_id: planId,
          error: (e as Error).message,
        });
      }
    }
    return { plan_id: planId, approved, new_mode: previous };
  }

  /**
   * S10 — rollback a previously-approved plan's file-level mutations. Thin
   * wrapper around `rollbackPlan` so the RPC/tool layers can dispatch on the
   * runtime instance.
   */
  async rollbackPlan(args: { plan_id?: string; reason?: string } = {}): Promise<PlanRollbackResult> {
    const { rollbackPlan } = await import("./plan-mode/rollback.js");
    return rollbackPlan(
      {
        sessionStore: this.deps.sessionStore,
        rollbackLedger: this._rollbackLedger,
        threadId: this.activeThreadId,
        agentId: this._agentId,
        cwd: this.cwd,
        emit: this.deps.emit,
        planFilePathResolver: () => this._planFilePath(),
      },
      args,
    );
  }

  // ------------------------------------------------------------------- S11 tasks --

  /** S11 — in-memory task snapshot. Source of truth is the SessionStore append log. */
  private _activeTasks: Map<string, TaskRecord> = new Map();
  /** S11 — last-emitted task_counts; used for coalescing dedupe. */
  private _lastEmittedCounts: TaskCounts | null = null;

  /** S11 — read-only view of the runtime's active tasks. */
  get activeTasks(): ReadonlyMap<string, TaskRecord> {
    return this._activeTasks;
  }

  /** S11 — current derived counts snapshot. */
  get taskCounts(): Readonly<TaskCounts> {
    return this._computeTaskCounts();
  }

  private _computeTaskCounts(): TaskCounts {
    const c: TaskCounts = {
      pending: 0,
      in_progress: 0,
      completed: 0,
      failed: 0,
      cancelled: 0,
    };
    for (const t of this._activeTasks.values()) {
      c[t.status] = (c[t.status] ?? 0) + 1;
    }
    return c;
  }

  private _snapshotTasksToRecord(): Record<string, TaskRecord> {
    const out: Record<string, TaskRecord> = {};
    for (const [k, v] of this._activeTasks) out[k] = v;
    return out;
  }

  /**
   * Emit `task_counts` only when the snapshot actually changed. Reduces
   * event-stream noise when no-op updates or identical transitions fire.
   */
  private _maybeEmitCounts(counts: TaskCounts): void {
    const prev = this._lastEmittedCounts;
    if (
      prev &&
      prev.pending === counts.pending &&
      prev.in_progress === counts.in_progress &&
      prev.completed === counts.completed &&
      prev.failed === counts.failed &&
      prev.cancelled === counts.cancelled
    ) {
      return;
    }
    this._lastEmittedCounts = { ...counts };
    this.deps.emit({
      type: "task_counts",
      thread_id: this.activeThreadId,
      counts,
    });
  }

  /**
   * S11 — fire a task lifecycle hook. TaskCreated is vetoable; the rest are
   * observational (veto ignored). When `allowed` is false, caller aborts the
   * operation and returns the block reason.
   */
  private async _fireTaskHook(
    event:
      | "TaskCreated"
      | "TaskUpdated"
      | "TaskCompleted"
      | "TaskFailed"
      | "TaskCancelled",
    extras: Record<string, unknown>,
  ): Promise<{ allowed: boolean; reason?: string }> {
    const he = this.deps.hooksEngine;
    if (!he) return { allowed: true };
    try {
      const payload: HookPayload = {
        ...this._buildHookPayload(event),
        ...extras,
      };
      const result = await he.run(event, payload);
      if (!result.allowed) {
        return {
          allowed: false,
          reason: result.blockers[0]?.reason ?? "blocked",
        };
      }
      return { allowed: true };
    } catch {
      // Hook engine errors are already surfaced as hook_error events; the
      // task operation proceeds.
      return { allowed: true };
    }
  }

  /**
   * S11 — create a new task. Caller identity is passed explicitly (the tool
   * wrapper supplies it from state; the runtime's own `agentId` is the
   * fallback for RPC invocation).
   */
  async taskCreate(
    args: {
      title: string;
      description?: string;
      priority?: "low" | "normal" | "high";
      depends_on?: string[];
      assignee_agent_id?: string;
      metadata?: Record<string, unknown>;
    },
    callerAgentId: string,
  ): Promise<{
    task: TaskRecord;
    counts: TaskCounts;
    state_delta: {
      active_tasks: Record<string, TaskRecord>;
      task_counts: TaskCounts;
    };
  }> {
    const creator = callerAgentId || this._agentId;
    // Cap check.
    const cap = this.deps.settings?.tasks?.max_active_tasks ?? 200;
    if (this._activeTasks.size >= cap) {
      throw new Error(
        `ETASK_CAP: active task cap ${cap} reached; cannot create new task`,
      );
    }
    let normalized;
    try {
      normalized = normalizeCreateArgs(args, creator, this.activeThreadId);
    } catch (e) {
      if (e instanceof TaskValidationError) throw new Error(e.message);
      throw e;
    }
    // Soft-warn missing dependencies.
    for (const depId of normalized.depends_on) {
      if (!this._activeTasks.has(depId)) {
        this.deps.emit({
          type: "task_dep_missing",
          agent_id: creator,
          task_id: "<pending>",
          missing_dep_id: depId,
        });
      }
    }
    const now = new Date().toISOString();
    const task: TaskRecord = {
      ...normalized,
      task_id: randomUUID(),
      created_at: now,
      updated_at: now,
    };
    // Hook veto path — run BEFORE any SessionEntry / state mutation.
    const hookResult = await this._fireTaskHook("TaskCreated", { task });
    if (!hookResult.allowed) {
      throw new Error(
        `ETASK_HOOK_BLOCKED: ${hookResult.reason ?? "TaskCreated hook blocked"}`,
      );
    }
    if (this.deps.sessionStore) {
      try {
        this.deps.sessionStore.appendEntry({
          thread_id: this.activeThreadId,
          parent_id: this.deps.sessionStore.getLeaf(this.activeThreadId),
          kind: "task_create",
          payload: { ...task },
        });
      } catch {
        /* best-effort */
      }
    }
    this._activeTasks.set(task.task_id, task);
    const counts = this._computeTaskCounts();
    this.deps.emit({ type: "task_created", task });
    this._maybeEmitCounts(counts);
    return {
      task,
      counts,
      state_delta: {
        active_tasks: this._snapshotTasksToRecord(),
        task_counts: counts,
      },
    };
  }

  /**
   * S11 — update an existing task. Validates the transition; appends a
   * `task_update` SessionEntry with the diff; fires TaskUpdated or the
   * terminal-specific hook variant.
   */
  async taskUpdate(
    args: {
      task_id: string;
      status?: TaskStatus;
      title?: string;
      description?: string;
      priority?: "low" | "normal" | "high";
      metadata_patch?: Record<string, unknown>;
    },
    callerAgentId: string,
  ): Promise<{
    task: TaskRecord;
    counts: TaskCounts;
    state_delta: {
      active_tasks: Record<string, TaskRecord>;
      task_counts: TaskCounts;
    };
  }> {
    void callerAgentId;
    const prev = this._activeTasks.get(args.task_id);
    if (!prev) {
      throw new Error(`ETASK_NOT_FOUND: ${args.task_id}`);
    }
    if (isNoop(prev, args)) {
      const counts = this._computeTaskCounts();
      return {
        task: prev,
        counts,
        state_delta: {
          active_tasks: this._snapshotTasksToRecord(),
          task_counts: counts,
        },
      };
    }
    // Validate transition early so hooks don't fire on invalid patches.
    if (args.status !== undefined) validateTransition(prev.status, args.status);
    let next: TaskRecord;
    try {
      next = applyUpdate(prev, args);
    } catch (e) {
      if (e instanceof TaskValidationError) throw new Error(e.message);
      throw e;
    }
    const diff = diffForUpdate(prev, next);
    const event =
      next.status === "completed"
        ? "TaskCompleted"
        : next.status === "failed"
          ? "TaskFailed"
          : next.status === "cancelled"
            ? "TaskCancelled"
            : "TaskUpdated";
    const hookExtras: Record<string, unknown> = { task: next };
    if (event === "TaskUpdated") {
      hookExtras.diff = diff;
      hookExtras.prev_status = prev.status;
      hookExtras.next_status = next.status;
    }
    const reason =
      args.metadata_patch && typeof args.metadata_patch.cancel_reason === "string"
        ? args.metadata_patch.cancel_reason
        : undefined;
    if (reason !== undefined && (event === "TaskCancelled" || event === "TaskFailed")) {
      hookExtras.reason = reason;
    }
    // Observational hooks: veto ignored per spec. TaskCreated is not in this
    // code path.
    await this._fireTaskHook(event, hookExtras);
    if (this.deps.sessionStore) {
      try {
        this.deps.sessionStore.appendEntry({
          thread_id: this.activeThreadId,
          parent_id: this.deps.sessionStore.getLeaf(this.activeThreadId),
          kind: "task_update",
          payload: {
            task_id: next.task_id,
            diff,
            prev_status: prev.status,
            next_status: next.status,
          },
        });
      } catch {
        /* best-effort */
      }
    }
    this._activeTasks.set(next.task_id, next);
    const counts = this._computeTaskCounts();
    this.deps.emit({
      type: "task_updated",
      task: next,
      diff,
      prev_status: prev.status,
      next_status: next.status,
    });
    if (next.status === "completed" && prev.status !== next.status) {
      this.deps.emit({ type: "task_completed", task: next });
    } else if (next.status === "failed" && prev.status !== next.status) {
      this.deps.emit({
        type: "task_failed",
        task: next,
        ...(reason !== undefined ? { reason } : {}),
      });
    } else if (next.status === "cancelled" && prev.status !== next.status) {
      this.deps.emit({
        type: "task_cancelled",
        task: next,
        ...(reason !== undefined ? { reason } : {}),
      });
    }
    this._maybeEmitCounts(counts);
    return {
      task: next,
      counts,
      state_delta: {
        active_tasks: this._snapshotTasksToRecord(),
        task_counts: counts,
      },
    };
  }

  /** S11 — shortcut for cancellation. */
  async taskStop(
    args: { task_id: string; reason?: string },
    callerAgentId: string,
  ): Promise<{
    task: TaskRecord;
    counts: TaskCounts;
    state_delta: {
      active_tasks: Record<string, TaskRecord>;
      task_counts: TaskCounts;
    };
  }> {
    return this.taskUpdate(
      {
        task_id: args.task_id,
        status: "cancelled",
        metadata_patch:
          args.reason !== undefined ? { cancel_reason: args.reason } : {},
      },
      callerAgentId,
    );
  }

  /** S11 — list tasks with filtering. Synchronous; in-memory only. */
  taskList(
    args: {
      status?: TaskStatus | TaskStatus[];
      assignee_agent_id?: string;
      scope?: "mine" | "all";
      include_terminal?: boolean;
    },
    callerAgentId: string,
  ): Array<TaskRecord & { blocked_by_incomplete_deps: boolean }> {
    const scope = args.scope ?? "mine";
    const caller = callerAgentId || this._agentId;
    const includeTerminal = args.include_terminal === true;
    let statusFilter: Set<TaskStatus> | null = null;
    if (Array.isArray(args.status)) {
      statusFilter = new Set(args.status);
    } else if (typeof args.status === "string") {
      statusFilter = new Set([args.status]);
    }
    const all = Array.from(this._activeTasks.values()).sort((a, b) =>
      a.created_at < b.created_at ? -1 : a.created_at > b.created_at ? 1 : 0,
    );
    const out: Array<TaskRecord & { blocked_by_incomplete_deps: boolean }> = [];
    for (const t of all) {
      // Scope filter.
      if (args.assignee_agent_id !== undefined) {
        if (t.assignee_agent_id !== args.assignee_agent_id) continue;
      } else if (scope === "mine") {
        if (t.assignee_agent_id !== caller) continue;
      }
      // Status filter takes precedence; when supplied explicitly, we include
      // the requested statuses (even if terminal) regardless of
      // include_terminal default.
      if (statusFilter) {
        if (!statusFilter.has(t.status)) continue;
      } else if (!includeTerminal && isTerminal(t.status)) {
        continue;
      }
      // Derived: blocked_by_incomplete_deps.
      let blocked = false;
      for (const depId of t.depends_on) {
        const dep = this._activeTasks.get(depId);
        if (!dep) continue; // missing dep — soft-warn at create; not blocking
        if (!isTerminal(dep.status) || dep.status !== "completed") {
          blocked = true;
          break;
        }
      }
      out.push({ ...t, blocked_by_incomplete_deps: blocked });
    }
    return out;
  }

  /** S11 — single-task lookup; returns null when missing. */
  taskGet(task_id: string): TaskRecord | null {
    return this._activeTasks.get(task_id) ?? null;
  }

  /**
   * S11 — cancel any in_progress tasks in this thread whose assignee is NOT
   * this runtime's own agent_id. Called from `abort()` when
   * `settings.tasks.cancel_subagent_tasks_on_parent_abort` is true.
   *
   * S12-minimal T7m — swap to real `_walkLineage()` (T2s SQL recursive
   * CTE). Any task assigned to a descendant agent in our lineage is
   * cancelled; sibling/unrelated agents are untouched. When no store is
   * wired the walk returns `[self]` so we cancel nothing — matching the
   * old approximation's degenerate case.
   */
  private async _cancelSubagentTasksOnAbort(): Promise<void> {
    const lineage = new Set(this._walkLineage());
    lineage.delete(this._agentId); // never cancel self-assigned tasks
    const tasks = Array.from(this._activeTasks.values());
    for (const t of tasks) {
      if (t.status !== "in_progress") continue;
      if (!lineage.has(t.assignee_agent_id)) continue;
      try {
        await this.taskUpdate(
          {
            task_id: t.task_id,
            status: "cancelled",
            metadata_patch: { cancel_reason: "parent_abort" },
          },
          this._agentId,
        );
      } catch {
        /* best-effort; abort must not throw on task side-effects */
      }
    }
  }

  // -------------------------------------------------------- S12-minimal subagents --

  /**
   * S12-minimal — in-memory map of spawned subagents, keyed by `subagent_id`.
   * Parent runtime owns every entry. `abort()` iterates this map to cascade
   * cancellation. Handles survive beyond the spawning tool call (async mode
   * ships in S12-extended; in S12-minimal sync-mode spawns remove the handle
   * on terminal transition via `_pruneSubagentOnTerminal`).
   */
  private readonly _subagents: Map<
    string,
    import("./subagent/handle.js").SubagentHandleRuntime
  > = new Map();

  /** Read-only view of direct children handles. */
  get subagents(): ReadonlyMap<string, import("./subagent/handle.js").SubagentHandleRuntime> {
    return this._subagents;
  }

  /**
   * S12b — orphan `subagent_spawn` entries discovered on
   * construction / `setThreadId`. Populated by `_scanForResumableSubagents`;
   * consumed by `resumeSubagent`. Not merged into `_subagents` until the
   * caller explicitly reconstructs a runtime.
   */
  private readonly _resumableSubagents: Map<
    string,
    {
      subagent_id: string;
      subagent_thread_id: string;
      parent_thread_id: string;
      execution_mode: import("./types.js").SubagentExecutionMode;
      agent_role: "subagent" | "coordinator";
      prompt?: string;
      tool_allowlist?: string[];
      permission_mode?: import("./types.js").PermissionMode;
      worktree_path?: string;
      metadata?: Record<string, unknown>;
      task_id?: string;
      last_event_at?: string;
    }
  > = new Map();

  /**
   * S12b — walk the parent thread's SessionStore append log for
   * `subagent_spawn` entries without a matching `subagent_end` or
   * `subagent_aborted`. Each orphan gets (a) a slot in `_resumableSubagents`
   * and (b) a `subagent_resumable` event on the parent emit. Does not
   * auto-spawn — user/UI calls `resumeSubagent` to reconstruct a runtime.
   */
  private _scanForResumableSubagents(threadId: string): void {
    if (!this.deps.sessionStore) return;
    try {
      const entries = this.deps.sessionStore.entries(threadId);
      const terminated = new Set<string>();
      for (const e of entries) {
        if (e.kind === "subagent_end" || e.kind === "subagent_aborted") {
          const sid = (e.payload as Record<string, unknown>).subagent_id;
          if (typeof sid === "string") terminated.add(sid);
        }
      }
      for (const e of entries) {
        if (e.kind !== "subagent_spawn") continue;
        const payload = e.payload as Record<string, unknown>;
        const sid = typeof payload.subagent_id === "string" ? payload.subagent_id : null;
        if (!sid || terminated.has(sid)) continue;
        // Already live in this runtime — skip (crash-resume is for recovery
        // across runtime instances).
        if (this._subagents.has(sid) || this._resumableSubagents.has(sid)) continue;
        const stid =
          typeof payload.subagent_thread_id === "string" ? payload.subagent_thread_id : "";
        const execRaw =
          typeof payload.execution_mode === "string" ? payload.execution_mode : "sync";
        const exec: import("./types.js").SubagentExecutionMode =
          execRaw === "async" || execRaw === "worktree" || execRaw === "sync"
            ? (execRaw as import("./types.js").SubagentExecutionMode)
            : "sync";
        const allow = Array.isArray(payload.tool_allowlist)
          ? (payload.tool_allowlist as unknown[]).filter((v): v is string => typeof v === "string")
          : undefined;
        const pm = typeof payload.permission_mode === "string" ? payload.permission_mode : undefined;
        const prompt = typeof payload.prompt === "string" ? payload.prompt : undefined;
        const wtPath = typeof payload.worktree_path === "string" ? payload.worktree_path : undefined;
        const meta = (payload.metadata as Record<string, unknown> | undefined) ?? undefined;
        const taskId = typeof payload.task_id === "string" ? payload.task_id : undefined;
        const lastAt = e.created_at ? new Date(e.created_at).toISOString() : undefined;
        const slot: {
          subagent_id: string;
          subagent_thread_id: string;
          parent_thread_id: string;
          execution_mode: import("./types.js").SubagentExecutionMode;
          agent_role: "subagent" | "coordinator";
          prompt?: string;
          tool_allowlist?: string[];
          permission_mode?: import("./types.js").PermissionMode;
          worktree_path?: string;
          metadata?: Record<string, unknown>;
          task_id?: string;
          last_event_at?: string;
        } = {
          subagent_id: sid,
          subagent_thread_id: stid,
          parent_thread_id: threadId,
          execution_mode: exec,
          agent_role: "subagent",
        };
        if (prompt !== undefined) slot.prompt = prompt;
        if (allow !== undefined) slot.tool_allowlist = allow;
        if (pm !== undefined) slot.permission_mode = pm as import("./types.js").PermissionMode;
        if (wtPath !== undefined) slot.worktree_path = wtPath;
        if (meta !== undefined) slot.metadata = meta;
        if (taskId !== undefined) slot.task_id = taskId;
        if (lastAt !== undefined) slot.last_event_at = lastAt;
        this._resumableSubagents.set(sid, slot);
        const ev: Record<string, unknown> = {
          type: "subagent_resumable",
          subagent_id: sid,
          subagent_thread_id: stid,
          needs_resume: true,
        };
        if (lastAt !== undefined) ev.last_event_at = lastAt;
        this.deps.emit(ev as unknown as import("./modes/rpc.js").RpcEvent);
      }
    } catch {
      /* best-effort — crash-resume is opportunistic */
    }
  }

  /**
   * S12b — reconstruct a child AgentRuntime for a previously-spawned
   * subagent whose runtime instance was lost (crash-resume). Binds the new
   * runtime to the subagent's original thread so the SessionStore lineage
   * carries through. Returns a fresh handle (status: running).
   */
  async resumeSubagent(args: {
    subagent_id: string;
  }): Promise<import("./types.js").SubagentHandle> {
    if (!this.deps.subagentFactory) {
      throw new Error("ESUBAGENT_NOT_WIRED: runtime.resumeSubagent requires a subagentFactory dep");
    }
    const slot = this._resumableSubagents.get(args.subagent_id);
    if (!slot) {
      throw new Error(
        `ESUBAGENT_NOT_RESUMABLE: no pending subagent with id ${args.subagent_id}`,
      );
    }
    const { buildHandleMeta } = await import("./subagent/spawn.js");
    const { createEventBridge } = await import("./subagent/event-bridge.js");

    // Build event bridge so resumed subagent events bubble to the parent.
    const turnEndWaiters: Array<() => void> = [];
    const bridge = createEventBridge({
      subagent_id: slot.subagent_id,
      subagent_thread_id: slot.subagent_thread_id,
      parentEmit: this.deps.emit,
      onEvent: (event) => {
        if ((event as { type?: string }).type === "turn_end") {
          const waiters = turnEndWaiters.splice(0, turnEndWaiters.length);
          for (const fn of waiters) {
            try { fn(); } catch { /* */ }
          }
        }
      },
    });

    const metaArgs: {
      subagent_id: string;
      subagent_thread_id: string;
      parent_agent_id: string;
      parent_thread_id: string;
      agent_role: "subagent" | "coordinator";
      execution_mode: import("./types.js").SubagentExecutionMode;
      metadata?: Record<string, unknown>;
      task_id?: string;
    } = {
      subagent_id: slot.subagent_id,
      subagent_thread_id: slot.subagent_thread_id,
      parent_agent_id: this._agentId,
      parent_thread_id: slot.parent_thread_id,
      agent_role: slot.agent_role,
      execution_mode: slot.execution_mode,
    };
    if (slot.metadata !== undefined) metaArgs.metadata = slot.metadata;
    if (slot.task_id !== undefined) metaArgs.task_id = slot.task_id;
    const meta = buildHandleMeta(metaArgs);
    if (slot.worktree_path !== undefined) meta.worktree_path = slot.worktree_path;

    // Terminal plumbing.
    let terminalResolve:
      | ((v: {
          status: "completed" | "failed" | "aborted";
          halt_reason?: string;
          summary?: string;
        }) => void)
      | null = null;
    const terminalPromise = new Promise<{
      status: "completed" | "failed" | "aborted";
      halt_reason?: string;
      summary?: string;
    }>((resolve) => {
      terminalResolve = resolve;
    });
    const markTerminalFn = async (
      status: "completed" | "failed" | "aborted",
      halt_reason?: string,
      summary?: string,
    ): Promise<void> => {
      const h = this._subagents.get(slot.subagent_id);
      if (!h) return;
      if (
        h.meta.status === "completed" ||
        h.meta.status === "failed" ||
        h.meta.status === "aborted"
      ) {
        return;
      }
      h.meta.status = status;
      h.meta.last_event_at = new Date().toISOString();
      if (halt_reason !== undefined) h.meta.halt_reason = halt_reason;
      if (summary !== undefined) h.meta.summary = summary;
      if (this.deps.sessionStore) {
        try {
          this.deps.sessionStore.appendEntry({
            thread_id: this.activeThreadId,
            parent_id: this.deps.sessionStore.getLeaf(this.activeThreadId),
            kind: status === "aborted" ? "subagent_aborted" : "subagent_end",
            payload: {
              subagent_id: slot.subagent_id,
              subagent_thread_id: slot.subagent_thread_id,
              status,
              ...(halt_reason !== undefined ? { halt_reason } : {}),
              ...(summary !== undefined ? { summary } : {}),
              ended_at: Date.now(),
              resumed: true,
            },
          });
        } catch {
          /* best-effort */
        }
      }
      this.deps.emit({
        type: status === "aborted" ? "subagent_aborted" : "subagent_end",
        subagent_id: slot.subagent_id,
        subagent_thread_id: slot.subagent_thread_id,
        status,
        ...(halt_reason !== undefined ? { halt_reason } : {}),
        ...(summary !== undefined ? { summary } : {}),
      });
      bridge.detach();
      for (const fn of h.cleanup) {
        try { await fn(); } catch { /* */ }
      }
      terminalResolve?.({
        status,
        ...(halt_reason !== undefined ? { halt_reason } : {}),
        ...(summary !== undefined ? { summary } : {}),
      });
    };

    const settings = this.deps.settings as import("./types.js").Settings;
    const parentMode =
      this.deps.permissionManager?.getMode()
      ?? settings?.permissions?.mode
      ?? "interactive";
    const factoryReq: import("./subagent/spawn.js").SubagentSpawnRequest = {
      subagent_id: slot.subagent_id,
      subagent_thread_id: slot.subagent_thread_id,
      parent_agent_id: this._agentId,
      parent_thread_id: slot.parent_thread_id,
      agent_role: slot.agent_role,
      execution_mode: slot.execution_mode,
      settings,
      tool_allowlist: slot.tool_allowlist ?? (this.deps.listParentTools?.() ?? []).slice(),
      permission_rules_patch: [],
      permission_mode: slot.permission_mode ?? parentMode,
      prompt: slot.prompt ?? "",
      parentEmit: bridge.subagentEmit,
      onTerminal: (status, halt_reason, summary) => {
        void markTerminalFn(status, halt_reason, summary);
      },
      timeout_ms: settings?.subagent?.default_timeout_ms ?? 600_000,
    };

    const factoryResult = await this.deps.subagentFactory(factoryReq);
    this._subagents.set(slot.subagent_id, {
      meta,
      runtime: factoryResult.runtime,
      cleanup: [factoryResult.cleanup],
      terminalPromise,
      markTerminal: markTerminalFn,
      turnEndWaiters,
    });
    void factoryResult.runPromise.then(
      (res) => markTerminalFn(res.status, res.halt_reason, res.summary),
      (err) => markTerminalFn("failed", (err as Error).message ?? "factory_error"),
    );
    // Remove the resumable slot once we've successfully reconstructed.
    this._resumableSubagents.delete(slot.subagent_id);
    // Emit a spawn-like event so observers can rebuild lineage trees.
    this.deps.emit({
      type: "subagent_resumed",
      subagent_id: slot.subagent_id,
      subagent_thread_id: slot.subagent_thread_id,
      parent_agent_id: this._agentId,
      execution_mode: slot.execution_mode,
    });
    return { ...meta };
  }

  /**
   * S12-minimal — walk the agent lineage from this runtime via the T2s
   * SessionStore CTE. Returns `[self, child, grandchild, ...]`; falls back
   * to `[self]` when no store is wired. Used by `abort()` to cascade and by
   * `_cancelSubagentTasksOnAbort` (T7m) to replace the S11 approximation.
   */
  _walkLineage(): string[] {
    if (!this.deps.sessionStore) return [this._agentId];
    try {
      return this.deps.sessionStore.walkAgentLineage(this._agentId);
    } catch {
      return [this._agentId];
    }
  }

  /**
   * S12-minimal — spawn a subagent under this runtime. Validates caps,
   * permission narrowing, and tool allowlist subset; persists
   * `thread_create` + `subagent_spawn` SessionEntries; delegates runtime
   * construction to the injected `subagentFactory`; in sync mode awaits the
   * subagent's terminal transition and returns a completion report.
   *
   * Errors throw with stable codes: EPERMISSION_ESCALATION,
   * EAGENT_TOOLS_ESCALATION, ESUBAGENT_CAP, ESUBAGENT_DEPTH,
   * ESUBAGENT_NOT_WIRED, ENOT_IMPLEMENTED_YET (async/worktree),
   * EHOOK_BLOCKED (SubagentStart veto).
   */
  async spawnSubagent(
    args: import("./types.js").SpawnSubagentArgs,
  ): Promise<{
    subagent_id: string;
    subagent_thread_id: string;
    status: "completed" | "failed" | "aborted" | "running" | "backgrounded";
    halt_reason?: string;
    summary?: string;
  }> {
    const {
      buildHandleMeta,
      buildSubagentSettings,
      computeDefaultAllowlist,
      newSpawnIds,
      validateCaps,
      validateExecutionMode,
      validatePermissionNarrowing,
      validateToolAllowlist,
    } = await import("./subagent/spawn.js");
    const { createEventBridge } = await import("./subagent/event-bridge.js");

    if (!this.deps.subagentFactory) {
      throw new Error("ESUBAGENT_NOT_WIRED: runtime.spawnSubagent requires a subagentFactory dep");
    }
    const settings = this.deps.settings;
    const subSettings = settings?.subagent;
    if (!subSettings || subSettings.enabled === false) {
      throw new Error("ESUBAGENT_DISABLED: settings.subagent.enabled is false");
    }

    // --- 1. Execution mode gate (sync / async / worktree). --------------
    const execMode = validateExecutionMode(args.execution_mode);
    if (execMode === "worktree" && !args.worktree_path) {
      throw new Error(
        'EWORKTREE_PATH_REQUIRED: execution_mode "worktree" requires a worktree_path',
      );
    }

    // --- 2. Permission narrowing on mode override. ----------------------
    const parentMode = this.deps.permissionManager?.getMode()
      ?? settings?.permissions?.mode
      ?? "interactive";
    validatePermissionNarrowing(parentMode, args.permission_mode);

    // --- 3. Tool allowlist subset check. --------------------------------
    const parentTools = this.deps.listParentTools?.() ?? [];
    // S14 — scratchpad tools are coordinator-scoped and injected by the
    // coordinator's subagentFactory wiring rather than the parent's
    // `listParentTools`. When the spawn carries `metadata.coordinator_id`,
    // treat the four Scratchpad* names as parent-available for subset-check
    // purposes. Runtime wiring surfaces the handlers at child construction.
    const effectiveParentTools =
      args.metadata && typeof (args.metadata as Record<string, unknown>).coordinator_id === "string"
        ? [
            ...parentTools,
            "ScratchpadRead",
            "ScratchpadWrite",
            "ScratchpadAppend",
            "ScratchpadDelete",
          ]
        : parentTools;
    validateToolAllowlist(effectiveParentTools, args.tool_allowlist);

    // --- 4. Caps. -------------------------------------------------------
    const currentLineageDepth = this._computeCurrentLineageDepth();
    validateCaps({
      currentDirectChildren: this._subagents.size,
      maxConcurrentDirect: subSettings.max_concurrent_direct,
      currentLineageDepth,
      maxLineageDepth: subSettings.max_lineage_depth,
    });

    // --- 5. SubagentStart hook veto (before any state change). ----------
    if (this.deps.hooksEngine) {
      const payload = {
        ...this._buildHookPayload("SubagentStart"),
        prompt: args.prompt,
        agent_role: args.agent_role ?? "subagent",
      };
      const result = await this.deps.hooksEngine.run("SubagentStart", payload).catch(() => null);
      if (result && !result.allowed) {
        const reason = result.blockers[0]?.reason ?? "blocked";
        throw new Error(`EHOOK_BLOCKED: SubagentStart veto (${reason})`);
      }
    }

    // --- 5b. Worktree creation (S12b). -----------------------------------
    // Must happen BEFORE SessionEntry persistence so conflicts/failures
    // leave zero side effects in the append log.
    let resolvedWorktreePath: string | undefined;
    if (execMode === "worktree") {
      const wt = await import("./subagent/worktree.js");
      try {
        resolvedWorktreePath = wt.resolveWorktreePath(
          this.cwd,
          args.worktree_path!,
          subSettings.worktree_base_path ?? ".oni/worktrees",
        );
        await wt.createWorktree(this.cwd, resolvedWorktreePath);
      } catch (e) {
        if (e instanceof wt.WorktreeError) {
          throw new Error(`${e.code}: ${e.message}`);
        }
        throw e;
      }
    }

    // --- 6. Compute spawn inputs. ---------------------------------------
    const ids = newSpawnIds();
    const childSettings = buildSubagentSettings(settings as Settings, args);
    const effectiveAllowlist = args.tool_allowlist ?? computeDefaultAllowlist(
      effectiveParentTools,
      subSettings.strip_tools_by_default ?? [],
    );

    // --- 7. Persist thread_create + subagent_spawn SessionEntries. ------
    if (this.deps.sessionStore) {
      try {
        // S12-extended — ensure the subagent's thread row exists in the
        // sessions table BEFORE any entries reference it via FK. Sub-thread
        // creation was implicit in S12-minimal (real factory happened to
        // drive it via the child runtime's first prompt); explicit create
        // makes SendMessage + sub-sub entries persistable without racing.
        if (!this.deps.sessionStore.get(ids.subagent_thread_id)) {
          this.deps.sessionStore.create({
            id: ids.subagent_thread_id,
            cwd: this.cwd,
            model: "mock",
          });
        }
        this.deps.sessionStore.appendEntry({
          thread_id: this.activeThreadId,
          parent_id: this.deps.sessionStore.getLeaf(this.activeThreadId),
          kind: "thread_create",
          payload: {
            thread_id: ids.subagent_thread_id,
            parent_thread_id: this.activeThreadId,
            agent_id: ids.subagent_id,
            parent_agent_id: this._agentId,
            agent_role: args.agent_role ?? "subagent",
            created_at: Date.now(),
          },
        });
        this.deps.sessionStore.appendEntry({
          thread_id: this.activeThreadId,
          parent_id: this.deps.sessionStore.getLeaf(this.activeThreadId),
          kind: "subagent_spawn",
          payload: {
            subagent_id: ids.subagent_id,
            subagent_thread_id: ids.subagent_thread_id,
            parent_agent_id: this._agentId,
            execution_mode: execMode,
            tool_allowlist: effectiveAllowlist,
            permission_mode: args.permission_mode ?? parentMode,
            prompt: args.prompt,
            ...(resolvedWorktreePath !== undefined ? { worktree_path: resolvedWorktreePath } : {}),
            ...(args.metadata !== undefined ? { metadata: args.metadata } : {}),
            ...(args.task_id !== undefined ? { task_id: args.task_id } : {}),
          },
        });
      } catch {
        /* best-effort — spawn still proceeds */
      }
    }

    // --- 8. Build bridge + handle meta. ---------------------------------
    // S12-extended — `onEvent` flushes `turnEndWaiters` on this handle
    // whenever the subagent emits `turn_end`. Used by SendMessage(wait: true)
    // to block the parent until the subagent consumes the injected message.
    // Captured in a closure because the handle is registered below.
    const turnEndWaiters: Array<() => void> = [];
    const bridge = createEventBridge({
      subagent_id: ids.subagent_id,
      subagent_thread_id: ids.subagent_thread_id,
      parentEmit: this.deps.emit,
      onEvent: (event: import("./modes/rpc.js").RpcEvent) => {
        if ((event as { type?: string }).type === "turn_end") {
          const waiters = turnEndWaiters.splice(0, turnEndWaiters.length);
          for (const fn of waiters) {
            try { fn(); } catch { /* */ }
          }
        }
      },
    });
    const meta = buildHandleMeta({
      subagent_id: ids.subagent_id,
      subagent_thread_id: ids.subagent_thread_id,
      parent_agent_id: this._agentId,
      parent_thread_id: this.activeThreadId,
      agent_role: args.agent_role ?? "subagent",
      execution_mode: execMode,
      ...(args.metadata !== undefined ? { metadata: args.metadata } : {}),
      ...(args.task_id !== undefined ? { task_id: args.task_id } : {}),
    });
    if (resolvedWorktreePath !== undefined) meta.worktree_path = resolvedWorktreePath;

    // --- 9. Terminal transition plumbing. --------------------------------
    let terminalResolve: ((v: { status: "completed" | "failed" | "aborted"; halt_reason?: string; summary?: string }) => void) | null = null;
    const terminalPromise = new Promise<{
      status: "completed" | "failed" | "aborted";
      halt_reason?: string;
      summary?: string;
    }>((resolve) => {
      terminalResolve = resolve;
    });
    const markTerminalFn = async (
      status: "completed" | "failed" | "aborted",
      halt_reason?: string,
      summary?: string,
    ): Promise<void> => {
      const handleEntry = this._subagents.get(ids.subagent_id);
      if (!handleEntry) return;
      if (
        handleEntry.meta.status === "completed" ||
        handleEntry.meta.status === "failed" ||
        handleEntry.meta.status === "aborted"
      ) {
        return; // idempotent
      }
      handleEntry.meta.status = status;
      handleEntry.meta.last_event_at = new Date().toISOString();
      if (halt_reason !== undefined) handleEntry.meta.halt_reason = halt_reason;
      if (summary !== undefined) handleEntry.meta.summary = summary;
      // Persist terminal SessionEntry.
      if (this.deps.sessionStore) {
        try {
          this.deps.sessionStore.appendEntry({
            thread_id: this.activeThreadId,
            parent_id: this.deps.sessionStore.getLeaf(this.activeThreadId),
            kind: status === "aborted" ? "subagent_aborted" : "subagent_end",
            payload: {
              subagent_id: ids.subagent_id,
              subagent_thread_id: ids.subagent_thread_id,
              status,
              ...(halt_reason !== undefined ? { halt_reason } : {}),
              ...(summary !== undefined ? { summary } : {}),
              ended_at: Date.now(),
            },
          });
        } catch {
          /* best-effort */
        }
      }
      // Emit lifecycle event on parent.
      this.deps.emit({
        type: status === "aborted" ? "subagent_aborted" : "subagent_end",
        subagent_id: ids.subagent_id,
        subagent_thread_id: ids.subagent_thread_id,
        status,
        ...(halt_reason !== undefined ? { halt_reason } : {}),
        ...(summary !== undefined ? { summary } : {}),
      });
      // S12b — worktree mode fires a finalizable event so user/UI can decide
      // whether to merge/discard. Cleanup is NOT automatic (OQ-6).
      if (resolvedWorktreePath !== undefined) {
        this.deps.emit({
          type: "subagent_worktree_finalizable",
          subagent_id: ids.subagent_id,
          subagent_thread_id: ids.subagent_thread_id,
          worktree_path: resolvedWorktreePath,
          status,
        });
      }
      // Detach bridge + run cleanups.
      bridge.detach();
      for (const fn of handleEntry.cleanup) {
        try {
          await fn();
        } catch {
          /* best-effort */
        }
      }
      terminalResolve?.({ status, ...(halt_reason !== undefined ? { halt_reason } : {}), ...(summary !== undefined ? { summary } : {}) });
    };

    // --- 10. Delegate to factory to construct child runtime. ------------
    const factoryResult = await this.deps.subagentFactory({
      subagent_id: ids.subagent_id,
      subagent_thread_id: ids.subagent_thread_id,
      parent_agent_id: this._agentId,
      parent_thread_id: this.activeThreadId,
      agent_role: args.agent_role ?? "subagent",
      execution_mode: execMode,
      settings: childSettings,
      tool_allowlist: [...effectiveAllowlist],
      permission_rules_patch: args.permission_rules_patch ?? [],
      permission_mode: args.permission_mode ?? parentMode,
      prompt: args.prompt,
      ...(args.system_prompt !== undefined ? { system_prompt: args.system_prompt } : {}),
      ...(args.model !== undefined ? { model: args.model } : {}),
      ...(args.metadata !== undefined ? { metadata: args.metadata } : {}),
      ...(args.task_id !== undefined ? { task_id: args.task_id } : {}),
      ...(resolvedWorktreePath !== undefined ? { cwd_override: resolvedWorktreePath } : {}),
      parentEmit: bridge.subagentEmit,
      onTerminal: (status, halt_reason, summary) => {
        void markTerminalFn(status, halt_reason, summary);
      },
      timeout_ms: args.timeout_ms ?? subSettings.default_timeout_ms,
    });

    // --- 11. Register handle. -------------------------------------------
    this._subagents.set(ids.subagent_id, {
      meta,
      runtime: factoryResult.runtime,
      cleanup: [factoryResult.cleanup],
      terminalPromise,
      markTerminal: markTerminalFn,
      turnEndWaiters,
    });

    // S14 — if abort fired DURING spawn (between abort()'s `_isAborted=true`
    // and this handle registering in `_subagents`), the abort cascade skipped
    // us. Flip to terminal immediately so sync-mode spawn returns {aborted}
    // instead of hanging on the factory's runPromise.
    if (this._isAborted) {
      try {
        factoryResult.runtime.abort();
      } catch {
        /* best-effort */
      }
      void markTerminalFn("aborted", "parent_abort");
    }

    // Emit spawn event + counts.
    this.deps.emit({
      type: "subagent_spawned",
      subagent_id: ids.subagent_id,
      subagent_thread_id: ids.subagent_thread_id,
      parent_agent_id: this._agentId,
      agent_role: meta.agent_role,
      execution_mode: execMode,
      tool_allowlist: effectiveAllowlist,
    });

    // --- 12. Couple factory's runPromise with terminal transition. ------
    void factoryResult.runPromise.then(
      (res) => markTerminalFn(res.status, res.halt_reason, res.summary),
      (err) => markTerminalFn("failed", (err as Error).message ?? "factory_error"),
    );

    // --- 13. Async mode: return running handle immediately. -------------
    // S12-extended — async spawn returns {status: "running"} without
    // blocking the parent turn. Events continue bubbling via the bridge;
    // the handle transitions to terminal in the background via the
    // factory's runPromise coupling installed above.
    if (execMode === "async") {
      return {
        subagent_id: ids.subagent_id,
        subagent_thread_id: ids.subagent_thread_id,
        status: "running",
      };
    }

    // --- 14. Sync mode: await terminal with timeout + auto-background. --
    const timeoutMs = args.timeout_ms ?? subSettings.default_timeout_ms;
    // S12b — auto-background timer. `null` disables; undefined defaults to
    // settings.subagent.default_auto_background_ms; a positive number races
    // the terminal promise and returns `{status: "backgrounded"}` when it
    // fires first. Subagent runtime KEEPS running; events keep streaming.
    const autoBgArg = args.auto_background_after_ms;
    const autoBgMs: number | null =
      autoBgArg === null
        ? null
        : typeof autoBgArg === "number"
          ? autoBgArg
          : (subSettings.default_auto_background_ms ?? null);

    const timeout = new Promise<"timeout">((resolve) =>
      setTimeout(() => resolve("timeout"), timeoutMs),
    );
    let autoBgTimer: ReturnType<typeof setTimeout> | null = null;
    const autoBg: Promise<"auto_bg"> | null =
      autoBgMs !== null && autoBgMs > 0
        ? new Promise<"auto_bg">((resolve) => {
            autoBgTimer = setTimeout(() => resolve("auto_bg"), autoBgMs);
          })
        : null;
    const outcome = await Promise.race([
      terminalPromise.then((r) => r),
      timeout,
      ...(autoBg ? [autoBg] : []),
    ]);
    if (autoBgTimer) clearTimeout(autoBgTimer);
    if (outcome === "auto_bg") {
      // Flip handle status without firing cleanup/terminal. Subagent keeps
      // running; events keep bubbling; terminal-transition plumbing still
      // fires when the factory's runPromise settles later.
      const handle = this._subagents.get(ids.subagent_id);
      if (handle && handle.meta.status === "running") {
        handle.meta.status = "backgrounded";
        handle.meta.last_event_at = new Date().toISOString();
      }
      this.deps.emit({
        type: "subagent_backgrounded",
        subagent_id: ids.subagent_id,
        subagent_thread_id: ids.subagent_thread_id,
        reason: "auto_background_after_ms",
        auto_background_after_ms: autoBgMs,
      });
      return {
        subagent_id: ids.subagent_id,
        subagent_thread_id: ids.subagent_thread_id,
        status: "backgrounded" as const,
      };
    }
    if (outcome === "timeout") {
      // Trigger abort to clean up; await its terminal transition.
      try {
        factoryResult.runtime.abort();
      } catch {
        /* */
      }
      await markTerminalFn("aborted", "timeout");
      return {
        subagent_id: ids.subagent_id,
        subagent_thread_id: ids.subagent_thread_id,
        status: "aborted",
        halt_reason: "timeout",
      };
    }
    const result: {
      subagent_id: string;
      subagent_thread_id: string;
      status: "completed" | "failed" | "aborted";
      halt_reason?: string;
      summary?: string;
    } = {
      subagent_id: ids.subagent_id,
      subagent_thread_id: ids.subagent_thread_id,
      status: outcome.status,
    };
    if (outcome.halt_reason !== undefined) result.halt_reason = outcome.halt_reason;
    if (outcome.summary !== undefined) result.summary = outcome.summary;
    return result;
  }

  /**
   * S12-minimal — parent-initiated abort of a single subagent by id. Calls
   * the subagent's runtime.abort() and transitions the handle to `aborted`.
   * Returns true when the handle was found.
   */
  async abortSubagent(subagent_id: string, reason?: string): Promise<boolean> {
    const handle = this._subagents.get(subagent_id);
    if (!handle) return false;
    try {
      handle.runtime.abort();
    } catch {
      /* */
    }
    await handle.markTerminal("aborted", reason ?? "parent_abort");
    return true;
  }

  // -------------------------------------------------- S12-extended subagent API --

  /**
   * S12-extended — enqueue a user-level follow-up message into a running
   * subagent's S09 queue. When `wait: true` blocks the parent until the
   * subagent's next `turn_end` (capped by `timeout_ms` or
   * `settings.subagent.send_message_wait_ms`).
   *
   * Errors: ESUBAGENT_NOT_FOUND (unknown id), ESUBAGENT_TERMINAL (already
   * terminal), ESUBAGENT_WAIT_TIMEOUT (wait timed out).
   */
  async sendMessageToSubagent(args: {
    subagent_id: string;
    message: string;
    wait?: boolean;
    timeout_ms?: number;
  }): Promise<{
    subagent_id: string;
    enqueued_item_id?: string;
    waited: boolean;
    timed_out: boolean;
  }> {
    const handle = this._subagents.get(args.subagent_id);
    if (!handle) {
      throw new Error(`ESUBAGENT_NOT_FOUND: no subagent with id ${args.subagent_id}`);
    }
    if (
      handle.meta.status === "completed" ||
      handle.meta.status === "failed" ||
      handle.meta.status === "aborted"
    ) {
      throw new Error(
        `ESUBAGENT_TERMINAL: subagent ${args.subagent_id} is in terminal state "${handle.meta.status}"`,
      );
    }
    // Snapshot the subagent's follow_up queue BEFORE enqueue so we can find
    // the new item id for the response payload.
    const before = new Set(handle.runtime.queueSnapshot.follow_up.map((x) => x.id));
    // Enqueue on the subagent's own runtime (persists queue_enqueue on the
    // subagent's thread via its deps.sessionStore path).
    try {
      handle.runtime.followUpMsg(args.message);
    } catch (e) {
      throw new Error(
        `ESUBAGENT_ENQUEUE_FAILED: ${(e as Error).message ?? "unknown"}`,
      );
    }
    const after = handle.runtime.queueSnapshot.follow_up;
    const newItem = after.find((x) => !before.has(x.id));
    // Persist a subagent_message entry on the subagent's thread, direction
    // parent_to_sub, so lineage reconstructors can replay the message.
    if (this.deps.sessionStore) {
      try {
        this.deps.sessionStore.appendEntry({
          thread_id: handle.meta.subagent_thread_id,
          parent_id: this.deps.sessionStore.getLeaf(handle.meta.subagent_thread_id),
          kind: "subagent_message",
          payload: {
            subagent_id: handle.meta.subagent_id,
            parent_agent_id: this._agentId,
            direction: "parent_to_sub",
            message: args.message,
            item_id: newItem?.id,
            sent_at: Date.now(),
          },
        });
      } catch {
        /* best-effort */
      }
    }
    // Emit parent-visible event.
    this.deps.emit({
      type: "subagent_message_sent",
      subagent_id: handle.meta.subagent_id,
      subagent_thread_id: handle.meta.subagent_thread_id,
      direction: "parent_to_sub",
      message: args.message,
      item_id: newItem?.id,
    });

    if (!args.wait) {
      const out: {
        subagent_id: string;
        enqueued_item_id?: string;
        waited: boolean;
        timed_out: boolean;
      } = {
        subagent_id: handle.meta.subagent_id,
        waited: false,
        timed_out: false,
      };
      if (newItem?.id) out.enqueued_item_id = newItem.id;
      return out;
    }
    // Wait path: block until next turn_end OR terminal OR timeout.
    const capMs = this.deps.settings?.subagent?.send_message_wait_ms ?? 120_000;
    const timeoutMs = Math.min(args.timeout_ms ?? capMs, capMs);
    let timedOut = false;
    await new Promise<void>((resolve) => {
      let settled = false;
      const settle = () => {
        if (settled) return;
        settled = true;
        resolve();
      };
      handle.turnEndWaiters.push(settle);
      // Also settle if the subagent goes terminal while waiting.
      void handle.terminalPromise?.then(() => settle());
      setTimeout(() => {
        if (!settled) {
          timedOut = true;
          // Remove our waiter if still present.
          const idx = handle.turnEndWaiters.indexOf(settle);
          if (idx !== -1) handle.turnEndWaiters.splice(idx, 1);
          settle();
        }
      }, timeoutMs);
    });
    const out: {
      subagent_id: string;
      enqueued_item_id?: string;
      waited: boolean;
      timed_out: boolean;
    } = {
      subagent_id: handle.meta.subagent_id,
      waited: true,
      timed_out: timedOut,
    };
    if (newItem?.id) out.enqueued_item_id = newItem.id;
    return out;
  }

  /**
   * S12-extended — block until the subagent reaches a terminal state or
   * the timeout fires. Returns the final handle metadata.
   *
   * Errors: ESUBAGENT_NOT_FOUND, ESUBAGENT_WAIT_TIMEOUT.
   */
  async waitSubagent(args: {
    subagent_id: string;
    timeout_ms?: number;
  }): Promise<{
    handle: import("./types.js").SubagentHandle;
    status: import("./types.js").SubagentStatus;
    halt_reason?: string;
  }> {
    const handle = this._subagents.get(args.subagent_id);
    if (!handle) {
      throw new Error(`ESUBAGENT_NOT_FOUND: no subagent with id ${args.subagent_id}`);
    }
    if (
      handle.meta.status === "completed" ||
      handle.meta.status === "failed" ||
      handle.meta.status === "aborted"
    ) {
      const out: {
        handle: import("./types.js").SubagentHandle;
        status: import("./types.js").SubagentStatus;
        halt_reason?: string;
      } = {
        handle: { ...handle.meta },
        status: handle.meta.status,
      };
      if (handle.meta.halt_reason !== undefined) out.halt_reason = handle.meta.halt_reason;
      return out;
    }
    const timeoutMs = args.timeout_ms ?? 120_000;
    const timeout = new Promise<"timeout">((resolve) =>
      setTimeout(() => resolve("timeout"), timeoutMs),
    );
    const raceResult = await Promise.race([
      handle.terminalPromise?.then((r) => r) ?? new Promise(() => {}),
      timeout,
    ]);
    if (raceResult === "timeout") {
      throw new Error(
        `ESUBAGENT_WAIT_TIMEOUT: waitSubagent ${args.subagent_id} timed out after ${timeoutMs}ms`,
      );
    }
    const out: {
      handle: import("./types.js").SubagentHandle;
      status: import("./types.js").SubagentStatus;
      halt_reason?: string;
    } = {
      handle: { ...handle.meta },
      status: handle.meta.status,
    };
    if (handle.meta.halt_reason !== undefined) out.halt_reason = handle.meta.halt_reason;
    return out;
  }

  /**
   * S12-extended — list subagents. Direct scope enumerates in-memory
   * `_subagents`; lineage scope walks the SessionStore recursive CTE on
   * `agent_id` and reconstructs handles from `subagent_spawn` +
   * `subagent_end` / `subagent_aborted` entries.
   */
  listSubagents(args?: { scope?: "direct" | "lineage" }): import("./types.js").SubagentHandle[] {
    const scope = args?.scope ?? "direct";
    if (scope === "direct") {
      const out: import("./types.js").SubagentHandle[] = [];
      for (const h of this._subagents.values()) {
        out.push({ ...h.meta });
      }
      return out.sort((a, b) => (a.started_at < b.started_at ? -1 : a.started_at > b.started_at ? 1 : 0));
    }
    // Lineage: walk SessionStore from self.
    if (!this.deps.sessionStore) {
      return this.listSubagents({ scope: "direct" });
    }
    const lineageIds = this.deps.sessionStore.walkAgentLineage(this._agentId);
    // Drop self; reconstruct handles for every descendant.
    const descendants = lineageIds.slice(1);
    if (descendants.length === 0) return [];
    // Collect handle metas: prefer in-memory for direct children (fresher),
    // then reconstruct from SessionStore entries for indirect descendants.
    const byId = new Map<string, import("./types.js").SubagentHandle>();
    for (const h of this._subagents.values()) {
      byId.set(h.meta.subagent_id, { ...h.meta });
    }
    // For descendants not in _subagents (indirect), scan the parent's own
    // thread entries for subagent_spawn / subagent_end / subagent_aborted.
    // We also scan EACH subagent's thread entries (the sub's spawns live on
    // the sub's thread, since they are persisted by the sub runtime).
    const threadsToScan = new Set<string>();
    threadsToScan.add(this.activeThreadId);
    for (const h of this._subagents.values()) {
      threadsToScan.add(h.meta.subagent_thread_id);
    }
    const needed = new Set(descendants.filter((id) => !byId.has(id)));
    if (needed.size > 0) {
      for (const tid of threadsToScan) {
        if (needed.size === 0) break;
        const entries = this.deps.sessionStore.entries(tid);
        for (const e of entries) {
          const payload = e.payload as Record<string, unknown>;
          if (e.kind === "subagent_spawn") {
            const sid = typeof payload.subagent_id === "string" ? payload.subagent_id : null;
            if (sid && needed.has(sid)) {
              const stid = typeof payload.subagent_thread_id === "string" ? payload.subagent_thread_id : "";
              const pa = typeof payload.parent_agent_id === "string" ? payload.parent_agent_id : "";
              const em = typeof payload.execution_mode === "string" ? payload.execution_mode : "sync";
              byId.set(sid, {
                subagent_id: sid,
                subagent_thread_id: stid,
                agent_role: "subagent",
                parent_agent_id: pa,
                parent_thread_id: tid,
                execution_mode: em as import("./types.js").SubagentExecutionMode,
                status: "running",
                started_at: new Date(e.created_at ?? Date.now()).toISOString(),
                metadata: (payload.metadata as Record<string, unknown> | undefined) ?? {},
                needs_resume: true,
              });
              threadsToScan.add(stid);
              needed.delete(sid);
            }
          }
        }
      }
      // Second pass: scan for terminal entries to update status.
      for (const tid of threadsToScan) {
        const entries = this.deps.sessionStore.entries(tid);
        for (const e of entries) {
          if (e.kind !== "subagent_end" && e.kind !== "subagent_aborted") continue;
          const payload = e.payload as Record<string, unknown>;
          const sid = typeof payload.subagent_id === "string" ? payload.subagent_id : null;
          if (!sid) continue;
          const existing = byId.get(sid);
          if (!existing) continue;
          if (e.kind === "subagent_aborted") {
            existing.status = "aborted";
          } else {
            const statusStr = typeof payload.status === "string" ? payload.status : "completed";
            existing.status = statusStr as import("./types.js").SubagentStatus;
          }
          if (typeof payload.halt_reason === "string") existing.halt_reason = payload.halt_reason;
          if (typeof payload.summary === "string") existing.summary = payload.summary;
          existing.needs_resume = false;
        }
      }
    }
    // Return descendants in lineage order, filtered to those we found metas for.
    return descendants
      .map((id) => byId.get(id))
      .filter((h): h is import("./types.js").SubagentHandle => h !== undefined)
      .sort((a, b) => (a.started_at < b.started_at ? -1 : a.started_at > b.started_at ? 1 : 0));
  }

  /**
   * S12-extended + S12b — drop a terminal subagent handle from `_subagents`.
   * Non-terminal subagents are rejected with ESUBAGENT_NON_TERMINAL.
   * `remove_worktree: true` shells `git worktree remove --force` when the
   * handle was spawned under execution_mode: "worktree".
   */
  async pruneSubagent(args: {
    subagent_id: string;
    remove_worktree?: boolean;
  }): Promise<{ subagent_id: string; pruned: boolean; worktree_removed?: boolean }> {
    const handle = this._subagents.get(args.subagent_id);
    if (!handle) {
      throw new Error(`ESUBAGENT_NOT_FOUND: no subagent with id ${args.subagent_id}`);
    }
    if (
      handle.meta.status !== "completed" &&
      handle.meta.status !== "failed" &&
      handle.meta.status !== "aborted"
    ) {
      throw new Error(
        `ESUBAGENT_NON_TERMINAL: subagent ${args.subagent_id} is "${handle.meta.status}"; abort before pruning`,
      );
    }
    let worktreeRemoved = false;
    if (args.remove_worktree === true && handle.meta.worktree_path) {
      const wt = await import("./subagent/worktree.js");
      try {
        await wt.removeWorktree(this.cwd, handle.meta.worktree_path);
        worktreeRemoved = true;
      } catch (e) {
        // Re-throw as a stable runtime error — caller must see it.
        if (e instanceof wt.WorktreeError) {
          throw new Error(`${e.code}: ${e.message}`);
        }
        throw e;
      }
    }
    this._subagents.delete(args.subagent_id);
    this.deps.emit({
      type: "subagent_pruned",
      subagent_id: handle.meta.subagent_id,
      subagent_thread_id: handle.meta.subagent_thread_id,
      status: handle.meta.status,
      ...(worktreeRemoved ? { worktree_removed: true } : {}),
    });
    const out: { subagent_id: string; pruned: boolean; worktree_removed?: boolean } = {
      subagent_id: args.subagent_id,
      pruned: true,
    };
    if (worktreeRemoved) out.worktree_removed = true;
    return out;
  }

  /**
   * S13 — declarative N-worker swarm topologies. Composes on top of
   * spawnSubagent / waitSubagent / abortSubagent. Topologies: fan_out,
   * sequential, race, debate. See `src/subagent/swarm.ts` for full
   * lifecycle event vocabulary and per-topology semantics.
   */
  async runSwarm(
    args: import("./types.js").SwarmArgs,
  ): Promise<import("./types.js").SwarmResult> {
    const { runSwarm } = await import("./subagent/swarm.js");
    return runSwarm(this, args);
  }

  // --------------------------------------------------------- S14 coordinator --
  /**
   * S14 — supervisor-pattern coordinator over named worker profiles with a
   * sibling-shared scratchpad and auto-background-worker defaults. See
   * `src/subagent/coordinator.ts` for full surface documentation.
   */
  async startCoordinator(
    args: import("./types.js").CoordinatorArgs,
  ): Promise<import("./types.js").CoordinatorResult> {
    const { startCoordinator } = await import("./subagent/coordinator.js");
    return startCoordinator(this, args);
  }

  /** S14 — live snapshot of a coordinator's worker set. */
  listCoordinatorWorkers(args: {
    coordinator_id: string;
  }): Array<import("./types.js").CoordinatorWorkerResult> {
    const meta = this._coordinators.get(args.coordinator_id);
    if (!meta) {
      throw new Error(`ECOORDINATOR_NOT_FOUND: ${args.coordinator_id}`);
    }
    return meta.workers.map((w) => ({ ...w }));
  }

  /** S14 — drop a terminal coordinator's scratchpad + meta. */
  pruneCoordinator(args: { coordinator_id: string }): { pruned: boolean } {
    const meta = this._coordinators.get(args.coordinator_id);
    if (!meta) {
      throw new Error(`ECOORDINATOR_NOT_FOUND: ${args.coordinator_id}`);
    }
    if (
      meta.status !== "completed" &&
      meta.status !== "failed" &&
      meta.status !== "aborted" &&
      meta.status !== "timed_out"
    ) {
      throw new Error(
        `ECOORDINATOR_NON_TERMINAL: coordinator ${args.coordinator_id} is still running`,
      );
    }
    this._scratchpads.delete(args.coordinator_id);
    this._coordinators.delete(args.coordinator_id);
    return { pruned: true };
  }

  /** S14 — scratchpad accessor (used by workers' scratchpad tool handlers). */
  getScratchpad(coordinator_id: string): import("./subagent/scratchpad.js").Scratchpad | null {
    return this._scratchpads.get(coordinator_id) ?? null;
  }

  /** S14 — internal: set/clear `coordinator_brief` state channel. */
  _setCoordinatorBrief(brief: string | null): void {
    this._coordinatorBrief = brief;
  }
  /** S14 — read current brief (for system-prompt builder integration / tests). */
  get coordinatorBrief(): string | null { return this._coordinatorBrief; }
  private _coordinatorBrief: string | null = null;

  /** S14 — lazily-allocated maps populated by `startCoordinator`. */
  readonly _scratchpads: Map<string, import("./subagent/scratchpad.js").Scratchpad> = new Map();
  readonly _coordinators: Map<
    string,
    {
      workers: import("./types.js").CoordinatorWorkerResult[];
      topology: "fan_out" | "sequential";
      status: import("./types.js").CoordinatorResult["status"];
    }
  > = new Map();

  /**
   * S12-extended — return the full in-memory handle by id. Unknown id
   * raises ESUBAGENT_NOT_FOUND.
   */
  getSubagent(args: { subagent_id: string }): import("./types.js").SubagentHandle {
    const handle = this._subagents.get(args.subagent_id);
    if (!handle) {
      throw new Error(`ESUBAGENT_NOT_FOUND: no subagent with id ${args.subagent_id}`);
    }
    return { ...handle.meta };
  }

  /**
   * S12-minimal — compute the current lineage depth of this runtime.
   * Root = 1; every `parent_agent_id` adds a level. Used by the caps check
   * so spawning a child beyond the configured max_lineage_depth throws
   * `ESUBAGENT_DEPTH`.
   */
  private _computeCurrentLineageDepth(): number {
    return this._agentRole === "root" ? 1 : 2; // simple for S12-minimal; S12-extended uses full walk
  }

  // ------------------------------------------------------------------ S09 resume --

  /**
   * S09 — resume an interrupted turn per the stashed report. Strategy:
   *   - "inspect": read-only; returns report + last 20 entries.
   *   - "abandon_tool": writes a synthetic tool_result (is_error:true,
   *     content "ABANDONED: ...") + turn_end (stop_reason
   *     "resumed_after_abandon").
   *   - "retry_tool": re-invokes the original tool via the tool host. The
   *     retry goes through S05 permission + S06 hook gates FRESH (OQ-3).
   *     Currently invokes the handler directly (permissions/hooks wiring
   *     lives in the tool-executor node, not on the runtime's lookup path);
   *     this is documented as an S09 scope choice — see NOTES.
   *
   * Multi-orphan reports halt with `EINTERRUPTED_MULTI_ORPHAN`.
   */
  async resume(strategy: ResumeStrategy): Promise<ResumeResult> {
    if (!this.resumable || !this.resumeReport) {
      throw new Error("resume: no resumable turn");
    }
    const report = this.resumeReport;
    if (report.multi_orphan) {
      throw new Error("EINTERRUPTED_MULTI_ORPHAN: multiple orphan tool_calls in turn; manual triage required");
    }
    if (strategy === "inspect") {
      const allEntries = this.deps.sessionStore
        ? this.deps.sessionStore.entries(report.thread_id)
        : [];
      const tail = allEntries.slice(-20);
      this.deps.emit({
        type: "turn_resumed",
        thread_id: report.thread_id,
        strategy,
        turn_index: report.turn_index,
        agent_id: this._agentId,
      });
      return {
        strategy,
        thread_id: report.thread_id,
        turn_index: report.turn_index,
        applied_entries: tail,
      };
    }
    const applied: import("./types.js").SessionEntry[] = [];
    if (strategy === "abandon_tool") {
      if (this.deps.sessionStore) {
        const synthetic = this.deps.sessionStore.appendEntry({
          thread_id: report.thread_id,
          parent_id: this.deps.sessionStore.getLeaf(report.thread_id),
          kind: "message",
          payload: {
            role: "tool",
            content: [
              {
                type: "tool_result",
                tool_use_id: report.orphan_tool_call_id,
                content: "ABANDONED: turn interrupted by previous session crash; tool was not re-executed",
                is_error: true,
              },
            ],
          },
        });
        const te = this.deps.sessionStore.appendEntry({
          thread_id: report.thread_id,
          parent_id: this.deps.sessionStore.getLeaf(report.thread_id),
          kind: "custom",
          payload: {
            type: "turn_end",
            turn_index: report.turn_index,
            stop_reason: "resumed_after_abandon",
          },
        });
        applied.push(synthetic, te);
      }
      this.resumable = false;
      this.resumeReport = null;
      this.deps.emit({
        type: "turn_resumed",
        thread_id: report.thread_id,
        strategy,
        turn_index: report.turn_index,
        agent_id: this._agentId,
      });
      return {
        strategy,
        thread_id: report.thread_id,
        turn_index: report.turn_index,
        applied_entries: applied,
        halt_reason: "resumed_after_abandon",
      };
    }
    // retry_tool: re-invoke the original tool via the tool host.
    const host = this.deps.toolHost;
    if (!host) {
      throw new Error("resume: retry_tool requires a tool host on the runtime");
    }
    const handler = host.getHandler(report.orphan_tool_name);
    if (!handler) {
      throw new Error(`resume: tool "${report.orphan_tool_name}" not registered`);
    }
    // Re-run S05 permission gate (OQ-3) when a manager is wired.
    const pm = this.deps.permissionManager;
    if (pm) {
      const decision = await pm.evaluate(
        report.orphan_tool_name,
        report.orphan_tool_args ?? {},
        {
          agent_id: this._agentId,
          agent_role: this._agentRole,
          parent_agent_id: this._parentAgentId,
          cwd: this.cwd,
          tool: report.orphan_tool_name,
          args: report.orphan_tool_args ?? {},
          thread_id: report.thread_id,
        },
      );
      if (decision.effect === "deny") {
        throw new Error(`resume: retry blocked by permissions (${decision.reason})`);
      }
    }
    // Re-run S06 PreToolUse hook (OQ-3).
    const he = this.deps.hooksEngine;
    if (he) {
      const payload: import("./hooks/index.js").HookPayload = {
        ...this._buildHookPayload("PreToolUse"),
        tool: report.orphan_tool_name,
        args: report.orphan_tool_args ?? {},
      };
      const pre = await he.run("PreToolUse", payload);
      if (!pre.allowed) {
        throw new Error(`resume: retry blocked by hook (${pre.blockers[0]?.reason ?? "blocked"})`);
      }
    }
    let output = "";
    let isError = false;
    try {
      const result = (await handler(
        report.orphan_tool_args ?? {},
        { agent_id: this._agentId } as unknown as Record<string, unknown>,
      )) as { success: boolean; output?: string; error?: string };
      if (result.success) {
        output = result.output ?? "";
      } else {
        output = result.error ?? "tool error";
        isError = true;
      }
    } catch (e) {
      output = (e as Error).message ?? String(e);
      isError = true;
    }
    if (this.deps.sessionStore) {
      const entry = this.deps.sessionStore.appendEntry({
        thread_id: report.thread_id,
        parent_id: this.deps.sessionStore.getLeaf(report.thread_id),
        kind: "message",
        payload: {
          role: "tool",
          content: [
            {
              type: "tool_result",
              tool_use_id: report.orphan_tool_call_id,
              content: output,
              is_error: isError,
            },
          ],
        },
      });
      applied.push(entry);
    }
    this.resumable = false;
    this.resumeReport = null;
    this.deps.emit({
      type: "turn_resumed",
      thread_id: report.thread_id,
      strategy,
      turn_index: report.turn_index,
      agent_id: this._agentId,
    });
    return {
      strategy,
      thread_id: report.thread_id,
      turn_index: report.turn_index,
      applied_entries: applied,
    };
  }
}

/**
 * S09 — stable-JSON sha256 of the curated state subset used in checkpoint
 * entries. Deterministic key ordering so hashes are stable across runtime
 * restarts. Kept module-local to avoid a crypto import elsewhere.
 */
function computeStateHash(subset: {
  messages_length: number;
  turn_count: number;
  compact_escalation_level: number;
  skill_depth: number;
  halt_reason: string | null;
  aborted: boolean;
}): string {
  const ordered = {
    aborted: subset.aborted,
    compact_escalation_level: subset.compact_escalation_level,
    halt_reason: subset.halt_reason,
    messages_length: subset.messages_length,
    skill_depth: subset.skill_depth,
    turn_count: subset.turn_count,
  };
  return createHash("sha256").update(JSON.stringify(ordered)).digest("hex");
}

/**
 * Convenience: wire an AgentRuntime's hooks into an RpcContext so that RPC
 * prompt/steer/follow_up/abort commands drive a real graph turn.
 *
 * S05 — optionally wires permission manager hooks when a manager is supplied.
 */
export function wireRpcContext(
  ctx: RpcContext,
  runtime: AgentRuntime,
  extras?: {
    permissionManager?: import("./permissions/manager.js").PermissionManager;
    /** S06 — when present, `list_hooks` RPC enumerates from this engine. */
    hooksEngine?: HooksEngine;
  },
): void {
  ctx.onPrompt = async (args) => {
    await runtime.prompt({ text: args.text });
  };
  ctx.onSteer = async (text) => {
    runtime.steer(text);
  };
  ctx.onFollowUp = async (text) => {
    runtime.followUpMsg(text);
  };
  ctx.onAbort = async () => {
    runtime.abort();
  };
  ctx.onAbortBash = async () => {
    runtime.abortBash();
  };
  ctx.onCompact = async (customInstructions) => {
    await runtime.compactNow(customInstructions);
  };
  ctx.onSessionChange = (newSessionId) => {
    runtime.setThreadId(newSessionId);
  };
  ctx.onRollbackTurn = async (args) => runtime.rollbackTurn(args);
  // S09 — resume + clear_queue hooks. `resume` routes via the runtime's
  // stashed `resumeReport`; optional `thread_id` arg is informational (the
  // runtime only has one report at a time — multi-thread resume uses
  // `list_interrupted_turns` + per-thread runtime instances).
  ctx.onResume = async (args) => {
    void args.thread_id; // surfaced to the runtime via its current report
    return runtime.resume(args.strategy);
  };
  ctx.onClearQueue = async (args) => {
    const ids = runtime.clearQueue(args.queue);
    return { cleared_item_ids: ids };
  };
  // S10 — plan-mode hooks.
  ctx.onEnterPlanMode = async (args) =>
    runtime.enterPlanMode(
      args.plan_description !== undefined ? { plan_description: args.plan_description } : {},
    );
  ctx.onExitPlanMode = async (args) =>
    runtime.exitPlanMode({
      approved: args.approved,
      ...(args.plan_summary !== undefined ? { plan_summary: args.plan_summary } : {}),
    });
  ctx.onRollbackPlan = async (args) => runtime.rollbackPlan(args);
  // S11 — task lifecycle hooks. Caller identity is the runtime's own
  // agent_id when invoked through RPC (single-runtime-per-RPC-server).
  ctx.onTaskCreate = async (args) => {
    const r = await runtime.taskCreate(args, runtime.agentId);
    return { task: r.task, counts: r.counts };
  };
  ctx.onTaskUpdate = async (args) => {
    const r = await runtime.taskUpdate(args, runtime.agentId);
    return { task: r.task, counts: r.counts };
  };
  ctx.onTaskList = async (args) => {
    const tasks = runtime.taskList(args, runtime.agentId);
    return { tasks };
  };
  ctx.onTaskGet = async (args) => ({ task: runtime.taskGet(args.task_id) });
  ctx.onTaskStop = async (args) => {
    const r = await runtime.taskStop(args, runtime.agentId);
    return { task: r.task, counts: r.counts };
  };
  // S12-minimal — subagent lifecycle RPC hooks.
  ctx.onSpawnSubagent = async (args) => {
    const parsed: import("./types.js").SpawnSubagentArgs = {
      prompt: typeof args.prompt === "string" ? args.prompt : "",
    };
    if (args.agent_role === "subagent" || args.agent_role === "coordinator") {
      parsed.agent_role = args.agent_role;
    }
    if (typeof args.system_prompt === "string") parsed.system_prompt = args.system_prompt;
    if (typeof args.model === "string") parsed.model = args.model;
    if (Array.isArray(args.tool_allowlist)) {
      parsed.tool_allowlist = (args.tool_allowlist as unknown[]).filter(
        (v): v is string => typeof v === "string",
      );
    }
    if (
      args.permission_mode === "allow" ||
      args.permission_mode === "auto" ||
      args.permission_mode === "interactive" ||
      args.permission_mode === "plan" ||
      args.permission_mode === "deny"
    ) {
      parsed.permission_mode = args.permission_mode as import("./types.js").PermissionMode;
    }
    if (Array.isArray(args.permission_rules_patch)) {
      parsed.permission_rules_patch = args.permission_rules_patch as import("./types.js").Rule[];
    }
    if (
      args.execution_mode === "sync" ||
      args.execution_mode === "async" ||
      args.execution_mode === "worktree"
    ) {
      parsed.execution_mode = args.execution_mode as import("./types.js").SubagentExecutionMode;
    }
    if (typeof args.timeout_ms === "number") parsed.timeout_ms = args.timeout_ms;
    if (typeof args.worktree_path === "string") parsed.worktree_path = args.worktree_path;
    if (args.auto_background_after_ms === null) {
      parsed.auto_background_after_ms = null;
    } else if (typeof args.auto_background_after_ms === "number") {
      parsed.auto_background_after_ms = args.auto_background_after_ms;
    }
    if (typeof args.metadata === "object" && args.metadata !== null) {
      parsed.metadata = args.metadata as Record<string, unknown>;
    }
    if (typeof args.task_id === "string") parsed.task_id = args.task_id;
    return runtime.spawnSubagent(parsed);
  };
  ctx.onAbortSubagent = async (args) => {
    const ack = await runtime.abortSubagent(args.subagent_id, args.reason);
    return { ack };
  };
  // S12-extended — SendMessage / WaitSubagent / ListSubagents / Prune / Get.
  ctx.onSendMessage = async (args) => {
    const sArgs: {
      subagent_id: string;
      message: string;
      wait?: boolean;
      timeout_ms?: number;
    } = { subagent_id: args.subagent_id, message: args.message };
    if (typeof args.wait === "boolean") sArgs.wait = args.wait;
    if (typeof args.timeout_ms === "number") sArgs.timeout_ms = args.timeout_ms;
    return runtime.sendMessageToSubagent(sArgs);
  };
  ctx.onWaitSubagent = async (args) => {
    try {
      const r = await runtime.waitSubagent(args);
      const resp: {
        subagent_id: string;
        status: "completed" | "failed" | "aborted";
        halt_reason?: string;
        summary?: string;
        timed_out: boolean;
      } = {
        subagent_id: args.subagent_id,
        status: r.status as "completed" | "failed" | "aborted",
        timed_out: false,
      };
      if (r.halt_reason !== undefined) resp.halt_reason = r.halt_reason;
      if (r.handle.summary !== undefined) resp.summary = r.handle.summary;
      return resp;
    } catch (e) {
      const msg = (e as Error).message;
      if (msg.startsWith("ESUBAGENT_WAIT_TIMEOUT")) {
        return {
          subagent_id: args.subagent_id,
          status: "failed" as const,
          halt_reason: "wait_timeout",
          timed_out: true,
        };
      }
      throw e;
    }
  };
  ctx.onListSubagents = async (args) => {
    const scopeArg: { scope?: "direct" | "lineage" } = {};
    if (args.scope) scopeArg.scope = args.scope;
    return { subagents: runtime.listSubagents(scopeArg) };
  };
  ctx.onPruneSubagent = async (args) => {
    const pArgs: { subagent_id: string; remove_worktree?: boolean } = {
      subagent_id: args.subagent_id,
    };
    if (typeof args.remove_worktree === "boolean") pArgs.remove_worktree = args.remove_worktree;
    const r = await runtime.pruneSubagent(pArgs);
    // Normalize to { pruned: boolean } — runtime returns handle or similar.
    return { pruned: typeof r === "object" && r !== null && "pruned" in r ? Boolean((r as { pruned: unknown }).pruned) : true };
  };
  ctx.onGetSubagent = async (args) => ({ subagent: runtime.getSubagent(args) });
  // S12b — crash-resume reconstruction RPC.
  ctx.onResumeSubagent = async (args) => {
    const sub = await runtime.resumeSubagent({ subagent_id: args.subagent_id });
    return { subagent: sub };
  };
  // S13 — multi-topology swarm orchestration RPC.
  ctx.onRunSwarm = async (args) => runtime.runSwarm(args);
  // S14 — coordinator mode + scratchpad RPCs.
  ctx.onStartCoordinator = async (args) => runtime.startCoordinator(args);
  ctx.onListCoordinatorWorkers = async (args) => ({
    coordinator_id: args.coordinator_id,
    workers: runtime.listCoordinatorWorkers({ coordinator_id: args.coordinator_id }),
  });
  ctx.onScratchpadRead = async (args) => {
    const sp = runtime.getScratchpad(args.coordinator_id);
    if (!sp) throw new Error(`ECOORDINATOR_NOT_FOUND: ${args.coordinator_id}`);
    if (args.key !== undefined) {
      return { value: sp.read(args.key) ?? "" };
    }
    return { value: sp.snapshot() };
  };
  ctx.onScratchpadWrite = async (args) => {
    const sp = runtime.getScratchpad(args.coordinator_id);
    if (!sp) throw new Error(`ECOORDINATOR_NOT_FOUND: ${args.coordinator_id}`);
    sp.write(args.key, args.value);
    (runtime as unknown as { deps: { emit: (e: unknown) => void } }).deps.emit({
      type: "scratchpad_written",
      coordinator_id: args.coordinator_id,
      key: args.key,
      bytes: sp.size().bytes,
      op: "write",
    } as unknown as import("./modes/rpc.js").RpcEvent);
    return { ok: true };
  };
  ctx.onScratchpadAppend = async (args) => {
    const sp = runtime.getScratchpad(args.coordinator_id);
    if (!sp) throw new Error(`ECOORDINATOR_NOT_FOUND: ${args.coordinator_id}`);
    sp.append(args.key, args.value);
    (runtime as unknown as { deps: { emit: (e: unknown) => void } }).deps.emit({
      type: "scratchpad_written",
      coordinator_id: args.coordinator_id,
      key: args.key,
      bytes: sp.size().bytes,
      op: "append",
    } as unknown as import("./modes/rpc.js").RpcEvent);
    return { ok: true };
  };
  ctx.onScratchpadDelete = async (args) => {
    const sp = runtime.getScratchpad(args.coordinator_id);
    if (!sp) throw new Error(`ECOORDINATOR_NOT_FOUND: ${args.coordinator_id}`);
    const deleted = sp.delete(args.key);
    return { deleted };
  };
  // S04 — background bash task RPC hooks.
  ctx.onBashTaskList = async (args) => {
    const filter: { agent_id?: string; state?: "running" | "finished" } = {};
    if (args.agent_id) filter.agent_id = args.agent_id;
    if (args.state) filter.state = args.state;
    const tasks = runtime.bashRegistry.list(filter);
    return { tasks: tasks.map(redactTaskForRpc) };
  };
  ctx.onBashTaskGet = async (args) => {
    const task = runtime.bashRegistry.get(args.task_id);
    return { task: task ? redactTaskForRpc(task) : null };
  };
  ctx.onBashTaskKill = async (args) => {
    const opts: { signal?: "SIGTERM" | "SIGKILL" } = {};
    if (args.signal) opts.signal = args.signal;
    return runtime.bashRegistry.kill(args.task_id, opts);
  };
  // S19-minimal — MCP bridge read-side hooks.
  if (runtime.mcpBridge) {
    const bridge = runtime.mcpBridge;
    ctx.onMcpListServers = async () => ({ servers: bridge.listServers() });
    ctx.onMcpListTools = async (args) => {
      const tools = bridge.listTools(args.server);
      return {
        tools: tools.map((t) => ({
          name: t.name,
          description: t.description,
          inputSchema: t.inputSchema,
        })),
      };
    };
    // S19b — MCP resources.
    ctx.onMcpListResources = async (args) => ({
      resources: (await bridge.listResources(args.server)).map((r) => ({
        uri: r.uri,
        name: r.name,
        ...(r.description !== undefined ? { description: r.description } : {}),
        ...(r.mimeType !== undefined ? { mimeType: r.mimeType } : {}),
      })),
    });
    ctx.onMcpReadResource = async (args) => {
      const result = await bridge.readResource(args.server, args.uri);
      return {
        contents: result.contents.map((c) => ({
          uri: c.uri,
          ...(c.mimeType !== undefined ? { mimeType: c.mimeType } : {}),
          ...(c.text !== undefined ? { text: c.text } : {}),
          ...(c.blob !== undefined ? { blob: c.blob } : {}),
        })),
      };
    };
    // S19c — MCP prompts.
    ctx.onMcpListPrompts = async (args) => ({
      prompts: (await bridge.listPrompts(args.server)).map((p) => ({
        name: p.name,
        ...(p.description !== undefined ? { description: p.description } : {}),
        ...(p.arguments !== undefined ? { arguments: p.arguments } : {}),
      })),
    });
    ctx.onMcpGetPrompt = async (args) => {
      const result = await bridge.getPrompt(args.server, args.name, args.arguments);
      return {
        ...(result.description !== undefined ? { description: result.description } : {}),
        messages: result.messages.map((m) => ({ role: m.role, content: m.content })),
      };
    };
    // Slice D — surface server-originated elicitation prompts as runtime
    // events so the UI/SDK layer can collect a response and route back.
    bridge.setElicitationListener((event) => {
      (runtime as unknown as { deps: { emit: (e: unknown) => void } }).deps.emit({
        type: "elicitation_prompt",
        server_id: event.server_id,
        prompt_id: event.prompt_id,
        method: event.method,
        params: event.params,
      } as unknown as import("./modes/rpc.js").RpcEvent);
    });
    ctx.onMcpElicitationResolve = async (args) => bridge.resolveElicitation(args.prompt_id, args.response);
  }

  // S18 — tool_search RPC. Only wired when both a deferred registry and a
  // tool host are present on the runtime.
  if (runtime.deferredTools && runtime.toolHost) {
    const registry = runtime.deferredTools;
    const host = runtime.toolHost;
    ctx.onToolSearch = async (args) => {
      const query = args.query;
      const max_results = Math.max(1, Math.min(25, args.max_results ?? 5));
      const tools: Array<{
        name: string;
        description: string;
        parameters: Record<string, unknown>;
        score?: number;
      }> = [];
      const missing: string[] = [];
      if (query.toLowerCase().startsWith("select:")) {
        const names = query
          .slice("select:".length)
          .split(",")
          .map((n) => n.trim())
          .filter((n) => n.length > 0);
        for (const name of names) {
          const d = registry.get(name);
          if (d) {
            tools.push({
              name: d.name,
              description: d.description,
              parameters: d.parameters,
              score: 1,
            });
          } else {
            missing.push(name);
          }
        }
        tools.splice(max_results);
      } else {
        const hits = registry.search(query, { max_results });
        for (const h of hits) {
          tools.push({
            name: h.name,
            description: h.description,
            parameters: h.parameters,
            score: h.score,
          });
        }
      }
      const promoted: string[] = [];
      for (const t of tools) {
        if (registry.promote(t.name, host)) promoted.push(t.name);
      }
      const result: {
        tools: typeof tools;
        missing?: string[];
        promoted: string[];
      } = { tools, promoted };
      if (missing.length > 0) result.missing = missing;
      return result;
    };
  }

  // S17 — cursor-based tail + optional follow on a background bash task.
  ctx.onMonitorBashTask = async (args) => {
    const task_id = args.task_id;
    const cursor = args.cursor ?? 0;
    const follow = args.follow === true;
    const timeoutMs = args.timeout_ms ?? 500;
    const maxBytes = args.max_bytes ?? 64 * 1024;

    const snapshot = runtime.bashRegistry.get(task_id);
    if (!snapshot) throw new Error(`ETASK_NOT_FOUND: ${task_id}`);

    async function readOnce(): Promise<ReturnType<typeof runtime.bashRegistry.readTail>> {
      return runtime.bashRegistry.readTail(task_id, cursor, { max_bytes: maxBytes });
    }
    let tail = await readOnce();
    if (!tail) throw new Error(`ETASK_NOT_FOUND: ${task_id}`);

    // Follow loop: wait until new bytes arrive OR the task exits the running
    // state OR the timeout elapses. Poll on 50 ms; temp-file writes are buffered
    // but the registry forwards chunks synchronously, so latency is minimal.
    if (follow && tail.task_state === "running" && tail.next_cursor === cursor) {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, Math.min(50, Math.max(0, deadline - Date.now()))));
        const t = await readOnce();
        if (!t) break;
        if (t.next_cursor > cursor || t.task_state !== "running") {
          tail = t;
          break;
        }
      }
    }

    const task = runtime.bashRegistry.get(task_id);
    return {
      task_id,
      agent_id: task?.agent_id ?? snapshot.agent_id,
      state: tail.task_state,
      output: tail.output,
      next_cursor: tail.next_cursor,
      seq: tail.seq,
      finished: tail.task_state !== "running",
      exit_code: task?.exit_code ?? null,
      exit_signal: task?.exit_signal ?? null,
      duration_ms: task?.duration_ms ?? null,
      truncated: task?.truncated ?? false,
    };
  };
  // S05 — permission_decide always wires to the runtime's prompt registry.
  ctx.onPermissionDecide = async (args) => {
    const ack = runtime.resolvePermissionPrompt(args.prompt_id, args.effect, args.reason);
    return { ack };
  };
  // S05 — rule / mode management requires a PermissionManager.
  if (extras?.permissionManager) {
    const pm = extras.permissionManager;
    ctx.onSetPermissionMode = async (args) => pm.setMode(args.mode);
    ctx.onSetPermissionRule = async (args) => {
      const { rule_id } = await pm.addRule(args.rule, args.scope ?? "local");
      return { rule_id, source: "local" as const };
    };
    ctx.onDeletePermissionRule = async (args) => pm.deleteRule(args.rule_id, args.scope ?? "local");
    ctx.onListPermissionRules = async (args) => ({
      rules: pm.listRules(args.scope),
    });
  }
  // S06 — list_hooks requires a hooks engine. When absent the rpc handler
  // falls back to an empty list (see `list_hooks` in rpc.ts).
  if (extras?.hooksEngine) {
    const he = extras.hooksEngine;
    ctx.onListHooks = async (args) => {
      const ev = args.event as import("./hooks/index.js").HookEventName | undefined;
      const flat = he.list(ev);
      return {
        hooks: flat.map((h) => ({
          event: h.event,
          name: h.name,
          spec: h.spec as unknown as Record<string, unknown>,
        })),
      };
    };
  }
}
