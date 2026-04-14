/**
 * @internal — sanctioned bridge between `AgentRuntime` and the
 * `src/subagent/*` ops modules (`coordinator.ts`, `swarm.ts`, and
 * the soon-to-land `ops.ts` extraction from runtime.ts).
 *
 * History: ops files previously reached for `(parent as unknown as
 * { deps: ... }).deps.X` — a pattern the Apr-2026 review flagged as
 * "concrete signals that the design no longer fits the surface".
 * Runtime fields are still `private` (the class owns them); ops
 * modules now consume a typed read-only view via
 * `runtime._internals()` and a narrow mutation facade via
 * `runtime._internalsMut()`.
 *
 * This module intentionally contains NO runtime code — only shape
 * definitions — so importing it doesn't create a cycle with
 * `runtime.ts`.
 *
 * Part of the runtime-internals refactor plan at
 * `clean-room/parity/runtime-internals-refactor-prp.md`.
 */

import type { RpcEvent } from "./modes/rpc.js";
import type { Settings, PermissionMode, SubagentExecutionMode } from "./types.js";
import type { AgentRole } from "./runtime.js";
import type { SubagentHandleRuntime } from "./subagent/handle.js";
import type { SessionStore } from "./session-store.js";
import type { HooksEngine, HookPayload } from "./hooks/index.js";
import type { PermissionManager } from "./permissions/manager.js";
import type { SubagentSpawnRequest, SubagentFactoryResult } from "./subagent/spawn.js";

/**
 * Crash-recovery slot populated by the parent runtime's SessionStore
 * scan at construction. Consumed by `resumeSubagent`.
 */
export interface ResumableSubagentSlot {
  subagent_id: string;
  subagent_thread_id: string;
  parent_thread_id: string;
  execution_mode: SubagentExecutionMode;
  agent_role: "subagent" | "coordinator";
  prompt?: string;
  tool_allowlist?: string[];
  permission_mode?: PermissionMode;
  worktree_path?: string;
  metadata?: Record<string, unknown>;
  task_id?: string;
  last_event_at?: string;
}

/**
 * Narrow view of the `AgentRuntime` constructor `deps` object — only
 * the fields ops modules legitimately read. Additions land here in
 * the same commit that introduces the caller.
 */
export interface RuntimeDepsView {
  readonly emit: (event: RpcEvent) => void;
  readonly settings?: Settings;
  readonly listParentTools?: () => readonly string[];
  readonly sessionStore?: SessionStore;
  readonly hooksEngine?: HooksEngine;
  readonly permissionManager?: PermissionManager;
  readonly subagentFactory?: (req: SubagentSpawnRequest) => Promise<SubagentFactoryResult>;
}

/**
 * Read-only view of runtime internals consumed by ops modules.
 * Every field is readonly; mutation routes through
 * `RuntimeInternalsMut` (separate interface, distinct entry point).
 */
export interface RuntimeInternals {
  readonly deps: RuntimeDepsView;
  readonly subagents: ReadonlyMap<string, SubagentHandleRuntime>;
  /**
   * #19 — bounded log of handles that have transitioned to a terminal
   * status and been evicted from `subagents`. Insertion-ordered; size
   * capped by `settings.subagent.completed_log_size`. `listSubagents`,
   * `waitSubagent`, `sendMessageToSubagent`, and `pruneSubagent` consult
   * this map in addition to `subagents` so post-terminal reads preserve
   * the pre-#19 observable contract.
   */
  readonly completedSubagents: ReadonlyMap<string, SubagentHandleRuntime>;
  readonly resumableSubagents: ReadonlyMap<string, ResumableSubagentSlot>;
  readonly isAborted: boolean;
  readonly agentId: string;
  readonly activeThreadId: string;
  readonly agentRole: AgentRole;
  readonly parentAgentId: string | null;
  readonly cwd: string;
  /** Build a hook payload with shared fields (agent_id, cwd, session_id, …) pre-filled. */
  buildHookPayload(event: HookPayload["event"]): HookPayload;
  /** 1 for root, 2 for subagent/coordinator (S12-minimal approximation). */
  computeCurrentLineageDepth(): number;
}

/**
 * Mutation facade for ops modules that need to insert/remove subagent
 * handles or resumable slots. Kept separate from `RuntimeInternals`
 * so the read view stays honest (`readonly` all the way down).
 */
export interface RuntimeInternalsMut {
  registerSubagent(handle: SubagentHandleRuntime): void;
  dropSubagent(subagent_id: string): void;
  /**
   * #19 — move a terminal handle out of `subagents` and into
   * `completedSubagents`. If the completed log is at cap, the oldest
   * entry is evicted. No-op when the id is unknown or still live/non-terminal.
   */
  moveToCompleted(subagent_id: string): void;
  /** #19 — drop a handle from `completedSubagents`. Used by `pruneSubagent`. */
  dropCompleted(subagent_id: string): void;
  registerResumable(slot: ResumableSubagentSlot): void;
  dropResumable(subagent_id: string): void;
  setCoordinatorBrief(brief: string | null): void;
}
