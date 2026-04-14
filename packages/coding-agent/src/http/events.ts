/**
 * Slice A — Typed runtime-event schema.
 *
 * Discriminated union over every `type: "..."` literal currently emitted
 * via `runtime.deps.emit(...)` in `src/runtime.ts`, plus an open-shape
 * escape hatch (`UnknownRuntimeEvent`) that absorbs:
 *   - registry fan-out in `registry.on(...)` (emits `{ type: <dynamic> }`)
 *   - future additions before their PRP lands
 *   - driver-mapped pass-through events (`RpcEvent` cast sites)
 *
 * Consumption boundary only — runtime emit call-sites are NOT refactored.
 * Their existing object literals are assignable to the matching union
 * variants because literal types widen naturally under structural
 * compatibility.
 *
 * Enumeration procedure (for audit / drift detection):
 *
 *   rg -Nn 'this\.deps\.emit\(\s*\{?\s*type:\s*"[a-z_]+"' src/runtime.ts
 *
 * At authoring time (umbrella HEAD f9d72a7) the grep returns 34 distinct
 * literal types listed in `KNOWN_EVENT_TYPES` below. The union + list are
 * kept in lock-step; a compile-time assertion in the test file flags
 * drift between the two surfaces.
 *
 * Non-goals in this slice (see `clean-room/parity/sA-prp.md`):
 *   - Per-variant payload typing beyond what's trivially readable at the
 *     emit site. Tool-event `state_delta` bodies and other deep payloads
 *     stay `unknown`.
 *   - Zod / runtime validation. Events are trusted internal traffic.
 *   - JSON-schema export. Separate slice.
 */

// ---------------------------------------------------------------- variants

export interface SkillLoadErrorEvent {
  type: "skill_load_error";
  reason: string;
  cwd: string;
}

export interface ToolRolledBackEvent {
  type: "tool_rolled_back";
  agent_id: string;
  tool: string;
  path: string;
  reason: string;
  over_cap?: boolean;
}

export interface QueueUpdateEvent {
  type: "queue_update";
  steering: readonly unknown[];
  follow_up: readonly unknown[];
}

export interface QueueEnqueuePersistedEvent {
  type: "queue_enqueue_persisted";
  thread_id: string;
  queue: string;
  item_id: string;
  agent_id: string;
}

export interface QueueDrainPersistedEvent {
  type: "queue_drain_persisted";
  thread_id: string;
  queue: string;
  drained_item_ids: readonly string[];
  turn_index: number;
  agent_id: string;
}

export interface ThreadResumableEvent {
  type: "thread_resumable";
  thread_id: string;
  report: unknown;
}

export interface PromptRejectedByHookEvent {
  type: "prompt_rejected_by_hook";
  agent_id: string;
  reason: string;
}

export interface TurnStartEvent {
  type: "turn_start";
  turn_index: number;
}

export interface TurnEndEvent {
  type: "turn_end";
  turn_index: number;
  stop_reason: string;
}

export interface TurnResumedEvent {
  type: "turn_resumed";
  thread_id: string;
  strategy: string;
  turn_index: number;
  agent_id: string;
}

export interface PermissionDeniedEvent {
  type: "permission_denied";
  agent_id: string;
  tool: string;
  reason: string;
}

export interface PermissionTimeoutEvent {
  type: "permission_timeout";
  prompt_id: string;
  agent_id: string;
  tool: string;
}

export interface CheckpointWrittenEvent {
  type: "checkpoint_written";
  thread_id: string;
  turn_index: number;
  tool_call_id: string;
  agent_id: string;
}

export interface PlanModeAlreadyActiveEvent {
  type: "plan_mode_already_active";
  agent_id: string;
  plan_id: string;
}

export interface PlanModeEnteredEvent {
  type: "plan_mode_entered";
  agent_id: string;
  plan_id: string;
  previous_mode: string;
  cwd: string;
  plan_file_path: string;
}

export interface PlanModeExitedEvent {
  type: "plan_mode_exited";
  agent_id: string;
  plan_id: string;
  approved: boolean;
  new_mode: string;
  plan_file_path?: string;
}

export interface TaskPlanBridgeErrorEvent {
  type: "task_plan_bridge_error";
  plan_id: string;
  errors?: readonly unknown[];
  error?: string;
}

export interface TaskCountsEvent {
  type: "task_counts";
  thread_id: string;
  counts: unknown;
}

export interface TaskDepMissingEvent {
  type: "task_dep_missing";
  agent_id: string;
  task_id: string;
  missing_dep_id: string;
}

export interface TaskCreatedEvent {
  type: "task_created";
  task: unknown;
}

export interface TaskUpdatedEvent {
  type: "task_updated";
  task: unknown;
  diff: unknown;
  prev_status: string;
  next_status: string;
}

export interface TaskCompletedEvent {
  type: "task_completed";
  task: unknown;
}

export interface TaskFailedEvent {
  type: "task_failed";
  task: unknown;
  reason?: string;
}

export interface TaskCancelledEvent {
  type: "task_cancelled";
  task: unknown;
  reason?: string;
}

export interface SubagentResumableEvent {
  type: "subagent_resumable";
  subagent_id: string;
  subagent_thread_id: string;
  needs_resume: boolean;
  last_event_at?: number;
}

export interface SubagentResumedEvent {
  type: "subagent_resumed";
  subagent_id: string;
  subagent_thread_id: string;
  parent_agent_id: string;
  execution_mode: string;
}

export interface SubagentSpawnedEvent {
  type: "subagent_spawned";
  subagent_id: string;
  subagent_thread_id: string;
  parent_agent_id: string;
  agent_role: string;
  execution_mode: string;
  tool_allowlist: readonly string[];
}

export interface SubagentBackgroundedEvent {
  type: "subagent_backgrounded";
  subagent_id: string;
  subagent_thread_id: string;
  reason: string;
  auto_background_after_ms: number;
}

export interface SubagentMessageSentEvent {
  type: "subagent_message_sent";
  subagent_id: string;
  subagent_thread_id: string;
  direction: string;
  message: string;
  item_id?: string;
}

export interface SubagentPrunedEvent {
  type: "subagent_pruned";
  subagent_id: string;
  subagent_thread_id: string;
  status: string;
  worktree_removed?: boolean;
}

export interface SubagentAbortedEvent {
  type: "subagent_aborted";
  subagent_id: string;
  subagent_thread_id: string;
  status: string;
  halt_reason?: string;
}

export interface SubagentEndEvent {
  type: "subagent_end";
  subagent_id: string;
  subagent_thread_id: string;
  status: string;
  halt_reason?: string;
}

export interface SubagentWorktreeFinalizableEvent {
  type: "subagent_worktree_finalizable";
  subagent_id: string;
  subagent_thread_id: string;
  worktree_path: string;
  status: string;
}

export interface ScratchpadWrittenEvent {
  type: "scratchpad_written";
  coordinator_id: string;
  key: string;
  bytes: number;
  op: string;
}

export interface ElicitationPromptEventVariant {
  type: "elicitation_prompt";
  server_id: string;
  prompt_id: string;
  method: string;
  params: unknown;
}

export interface StorageDegradedEvent {
  type: "storage_degraded";
  source: string;
  error_message?: string;
  /**
   * Only present when the failure originated from a session-scoped
   * runtime. Consumed by the HTTP server to route the event to that
   * session's subscribers only — multi-tenant isolation.
   */
  session_id?: string;
  /**
   * Only emitted on session-scoped events so same-tenant subscribers
   * can discriminate subagent lineage. Global (session-less) events
   * strip this field to avoid cross-tenant metadata leaks.
   */
  agent_id?: string;
  at: number;
}

export interface StorageRecoveredEvent {
  type: "storage_recovered";
  source: string;
  session_id?: string;
  agent_id?: string;
  at: number;
}

// ------------------------------------------------------------------- union

export type KnownRuntimeEvent =
  | SkillLoadErrorEvent
  | ToolRolledBackEvent
  | QueueUpdateEvent
  | QueueEnqueuePersistedEvent
  | QueueDrainPersistedEvent
  | ThreadResumableEvent
  | PromptRejectedByHookEvent
  | TurnStartEvent
  | TurnEndEvent
  | TurnResumedEvent
  | PermissionDeniedEvent
  | PermissionTimeoutEvent
  | CheckpointWrittenEvent
  | PlanModeAlreadyActiveEvent
  | PlanModeEnteredEvent
  | PlanModeExitedEvent
  | TaskPlanBridgeErrorEvent
  | TaskCountsEvent
  | TaskDepMissingEvent
  | TaskCreatedEvent
  | TaskUpdatedEvent
  | TaskCompletedEvent
  | TaskFailedEvent
  | TaskCancelledEvent
  | SubagentResumableEvent
  | SubagentResumedEvent
  | SubagentSpawnedEvent
  | SubagentBackgroundedEvent
  | SubagentMessageSentEvent
  | SubagentPrunedEvent
  | SubagentAbortedEvent
  | SubagentEndEvent
  | SubagentWorktreeFinalizableEvent
  | ScratchpadWrittenEvent
  | ElicitationPromptEventVariant
  | StorageDegradedEvent
  | StorageRecoveredEvent;

export type KnownRuntimeEventType = KnownRuntimeEvent["type"];

export interface UnknownRuntimeEvent {
  type: string;
  [k: string]: unknown;
}

export type RuntimeEvent = KnownRuntimeEvent | UnknownRuntimeEvent;

/**
 * Sentinel list of known event type strings. Kept in lock-step with the
 * `KnownRuntimeEvent` union above — a compile-time coverage assertion in
 * `test/http/events.test.ts` flags drift. Add new entries here when you
 * add a new variant to the union.
 */
export const KNOWN_EVENT_TYPES = [
  "skill_load_error",
  "tool_rolled_back",
  "queue_update",
  "queue_enqueue_persisted",
  "queue_drain_persisted",
  "thread_resumable",
  "prompt_rejected_by_hook",
  "turn_start",
  "turn_end",
  "turn_resumed",
  "permission_denied",
  "permission_timeout",
  "checkpoint_written",
  "plan_mode_already_active",
  "plan_mode_entered",
  "plan_mode_exited",
  "task_plan_bridge_error",
  "task_counts",
  "task_dep_missing",
  "task_created",
  "task_updated",
  "task_completed",
  "task_failed",
  "task_cancelled",
  "subagent_resumable",
  "subagent_resumed",
  "subagent_spawned",
  "subagent_backgrounded",
  "subagent_message_sent",
  "subagent_pruned",
  "subagent_aborted",
  "subagent_end",
  "subagent_worktree_finalizable",
  "scratchpad_written",
  "elicitation_prompt",
  "storage_degraded",
  "storage_recovered",
] as const satisfies readonly KnownRuntimeEventType[];

const KNOWN_EVENT_SET: ReadonlySet<string> = new Set(KNOWN_EVENT_TYPES);

// ---------------------------------------------------------------- guards

/**
 * Narrow a `RuntimeEvent` to the specific variant identified by its
 * `type` literal. Consumers use this to pattern-match without having to
 * inline the discriminant string and payload shape at every call site:
 *
 *   if (isEvent(e, "turn_start")) {
 *     console.log(e.turn_index); // typed as number
 *   }
 */
export function isEvent<T extends KnownRuntimeEventType>(
  e: RuntimeEvent,
  t: T,
): e is Extract<KnownRuntimeEvent, { type: T }> {
  return e.type === t;
}

/**
 * Promote a `RuntimeEvent` from the open escape hatch to the closed
 * `KnownRuntimeEvent` union. Use when you need to branch over the full
 * set of known variants (e.g. `switch (e.type)` with a `never` default).
 */
export function isKnownEvent(e: RuntimeEvent): e is KnownRuntimeEvent {
  return KNOWN_EVENT_SET.has(e.type);
}
