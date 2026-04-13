# S12 Design Spec — Subagent Foundation

_Date: 2026-04-12. PRP: `clean-room/parity/s12-prp.md`. First Phase 5 slice (Multi-Agent). Consumes S01 (agent_role/agent_id/parent_agent_id channels), S02 (error taxonomy), S05 (PermissionManager), S06 (HooksEngine), S08 (subagent compaction brief), S09 (SessionStore shared DB + thread_id rebind + crash-resume), S11 (task lineage walk — real walk swap in this slice)._

## Architecture

```
SpawnSubagent tool (src/tools/subagent.ts)
  └─ runtime.spawnSubagent(args): Promise<SubagentHandle>
       ├─ validate allowlist ⊆ parent tools ∪ parent allowlist → EAGENT_TOOLS_ESCALATION
       ├─ validate permission_mode narrowing only → EPERMISSION_ESCALATION
       ├─ validate max_lineage_depth (walk parent_agent_id chain) → ESUBAGENT_DEPTH
       ├─ validate max_concurrent_direct (_subagents non-terminal count) → ESUBAGENT_CAP
       ├─ generate subagent_id = uuid(), subagent_thread_id = uuid()
       ├─ fire SubagentStart hook (vetoable; block → EHOOK_BLOCKED; no SessionEntry)
       ├─ SessionStore.appendEntry(parent thread, {kind: "thread_create", thread_id: sub, parent_thread_id: parent, agent_id: sub, parent_agent_id: parent, agent_role})
       ├─ SessionStore.appendEntry(parent thread, {kind: "subagent_spawn", subagent_id, subagent_thread_id, execution_mode, prompt_summary, task_id?})
       ├─ build subagent Settings = parent Settings with overrides (model, permission_mode, permission_rules_patch [source:"spawn"], tool_allowlist)
       ├─ subPerms = parent.permissionManager.fork({mode_override, rules_patch})
       ├─ subHooks = parent.hooksEngine.fork() if settings.subagent.inherit_hooks else new empty HooksEngine
       ├─ subToolHost = new ToolHost; register only allowlist tools (minus default-strip set)
       ├─ if execution_mode === "worktree": createWorktree(worktree_path) → cwd = resolved worktree path; else cwd = parent.cwd
       ├─ subRuntime = new AgentRuntime({
       │    compiled: parent.deps.compiled,                // share compiled graph
       │    threadId: subagent_thread_id,                  // NEW thread
       │    emit: wrappedEmit,                              // bubbles to parent + grandparents (lineage walk on emit)
       │    settings: subSettings,
       │    sessionStore: parent.deps.sessionStore,         // SHARED DB
       │    checkpointer: parent.deps.checkpointer,
       │    hooksEngine: subHooks,
       │    permissionManager: subPerms,
       │    toolHost: subToolHost,
       │    agentRole,
       │    parentAgentId: parent.agentId,
       │    agentIdProvider: () => subagent_id,             // deterministic for SessionStore attribution
       │    cwd: resolvedCwd,
       │    ...shared: dispatchDriver, signalRef, timer, systemPromptCache, skillRegistry
       │  })
       ├─ handle = { subagent_id, subagent_thread_id, agent_role, parent_agent_id, parent_thread_id, execution_mode, worktree_path?, status: "running", started_at, task_id, metadata }
       ├─ parent._subagents.set(subagent_id, {handle, runtime: subRuntime, cleanup})
       ├─ attachSubagentEventBridge(parent, sub, handle) — wires subRuntime emits to parent.deps.emit with lineage tags
       ├─ emit subagent_spawned {...handle}
       ├─ enqueue initial prompt via subRuntime.prompt(args.prompt) — started fire-and-forget for async; awaited-with-timeout for sync
       └─ switch execution_mode:
            - sync:     race(firstTurnEnd, auto_background_after_ms) — return {status: "completed"|"backgrounded", summary?}
            - async:    return {status: "running"} immediately; events continue streaming
            - worktree: same as async; worktree stays on disk until PruneSubagent

SendMessage tool + RPC
  └─ runtime.sendMessage({subagent_id, message, wait})
       ├─ lookup handle → ESUBAGENT_NOT_FOUND
       ├─ if handle.status in terminal set → ESUBAGENT_TERMINAL
       ├─ append {kind: "subagent_message", subagent_id, direction: "parent_to_sub", content_summary} on parent thread
       ├─ sub.runtime.enqueue("followUp", message)           // S09 queue
       ├─ emit subagent_message_sent
       ├─ fire SubagentMessage hook (parent side, observational)
       └─ if wait: race(nextTurnEnd(sub), settings.subagent.send_message_wait_ms) → return {status}
           else: return {delivered: true, status, last_event_at?}

WaitSubagent RPC (no tool)
  └─ runtime.waitSubagent({subagent_id, timeout_ms})
       ├─ if already terminal → return handle immediately
       └─ race(terminalPromise, timeout) → {subagent_id, status, halt_reason?, summary?}

AbortSubagent tool + RPC
  └─ runtime.abortSubagent({subagent_id, reason})
       ├─ lookup handle → ESUBAGENT_NOT_FOUND (idempotent on already-terminal)
       ├─ lineage = walkLineage(sessionStore, subagent_id) → [sub, grandsub, ...]
       ├─ for each descendant: dispatch local abort via _subagents map or best-effort (if runtime missing — e.g. crash-resume partial state — skip with warn)
       ├─ sub.runtime.abort(reason)
       ├─ append {kind: "subagent_aborted", subagent_id, reason, propagated_to: lineage} on parent thread
       ├─ fire SubagentStop hook for each aborted
       └─ emit subagent_aborted {subagent_id, reason, propagated_to}

ListSubagents tool + RPC
  └─ runtime.listSubagents({scope}): SubagentHandle[]
       ├─ scope === "direct" (default): values of _subagents map (in-memory)
       └─ scope === "lineage": walkSubagentsFromSessionStore(thread_id) — walks SessionStore subagent_spawn + subagent_end entries across descendant threads

PruneSubagent RPC
  └─ runtime.pruneSubagent({subagent_id, remove_worktree})
       ├─ lookup handle
       ├─ if !terminal → ESUBAGENT_RUNNING
       ├─ if remove_worktree && handle.worktree_path → worktree.removeWorktree(worktree_path, {force: true})
       ├─ _subagents.delete(subagent_id)
       └─ emit subagent_pruned

GetSubagent RPC
  └─ runtime.getSubagent({subagent_id}): SubagentHandle | null

Crash-resume (runtime.setThreadId extension)
  └─ walkSubagentsFromSessionStore(activeThreadId) → SubagentHandle[] where status NOT terminal & no end entry
       └─ for each → emit subagent_resumable {subagent_id, subagent_thread_id, needs_resume: true}
                    (do NOT auto-resume — per OQ-10, user/UI chooses)
```

## Types (src/types.ts)

```ts
export type SubagentStatus =
  | "running"
  | "backgrounded"
  | "waiting_for_message"
  | "completed"
  | "failed"
  | "aborted";

export type SubagentExecutionMode = "sync" | "async" | "worktree";

export interface SubagentHandle {
  subagent_id: string;
  subagent_thread_id: string;
  agent_role: "subagent" | "coordinator";
  parent_agent_id: string;
  parent_thread_id: string;
  execution_mode: SubagentExecutionMode;
  worktree_path?: string;
  status: SubagentStatus;
  started_at: string;
  last_event_at?: string;
  halt_reason?: HaltReason;
  summary?: string;
  task_id?: string;
  metadata: Record<string, unknown>;
  needs_resume?: boolean;
}

export interface SpawnSubagentArgs {
  agent_role?: "subagent" | "coordinator";
  prompt: string;
  system_prompt?: string;
  model?: string;
  tool_allowlist?: string[];
  permission_mode?: PermissionMode;
  permission_rules_patch?: PermissionRule[];
  execution_mode?: SubagentExecutionMode;
  worktree_path?: string;
  timeout_ms?: number;
  auto_background_after_ms?: number | null;
  metadata?: Record<string, unknown>;
  task_id?: string;
}

export interface SubagentSettings {
  enabled: boolean;
  max_concurrent_direct: number;       // 5
  max_lineage_depth: number;            // 3
  default_timeout_ms: number;           // 600_000
  default_auto_background_ms: number;   // 15_000
  send_message_wait_ms: number;         // 120_000
  inherit_hooks: boolean;               // true
  inherit_permissions: boolean;         // true
  strip_tools_by_default: string[];     // ["SpawnSubagent", "EnterPlanMode", "ExitPlanMode"]
  worktree_base_path: string;           // ".oni/worktrees"
  worktree_auto_prune_on_merge: boolean;// false (S13)
}
```

Extend `SessionEntryKind` union with: `thread_create`, `subagent_spawn`, `subagent_message`, `subagent_end`, `subagent_aborted`.

Extend `Settings` with `subagent?: SubagentSettings`.

## State channels (src/state.ts)

- `subagents_running: number` — lastValue reducer, default 0. Recomputed on each spawn/terminal as `_subagents.values().filter(h => !isTerminal(h.status)).length`.
- `subagents_total: number` — lastValue, default 0. Incremented on each spawn; never decremented.

## PermissionManager.fork (src/permissions/manager.ts)

```ts
/**
 * S12 — fork this manager into a child scope for a subagent. Returns a NEW
 * instance bound to `childSettings`, with `patch.rules_patch` appended at
 * `source: "spawn"` precedence, and `patch.mode_override` applied if present.
 * The returned manager shares no mutable state with `this`.
 */
fork(patch: {
  settings: Settings;
  mode_override?: PermissionMode;
  rules_patch?: PermissionRule[];
}): PermissionManager
```

Contract: `fork` must never widen scope. The constructor validates
`childMode <= parentMode` under the strictness order
`allow < auto < interactive < plan < deny`; violations throw
`EPERMISSION_ESCALATION`.

## HooksEngine.fork (src/hooks/engine.ts)

```ts
/**
 * S12 — fork: return a new HooksEngine with the same hook configuration and
 * an independent listener/timer state. Config is deep-copied; no hook state
 * is shared. When `inherit: false` is passed, returns a fresh engine with
 * an empty config.
 */
fork(opts?: { inherit?: boolean }): HooksEngine
```

## SessionStore SQL helpers (src/session-store.ts)

```ts
/**
 * S12 — list direct child threads (subagent threads whose parent_thread_id
 * matches). Uses a single SELECT.
 */
listChildThreads(parentThreadId: string): string[]

/**
 * S12 — walk descendant agent_ids via recursive CTE on thread_create entries.
 * Returns agent_ids in depth-first order: [self, direct children, their
 * children, ...]. Depth capped at 10 to defend against pathological data.
 */
walkAgentLineage(agentId: string): string[]
```

SQL for the CTE (SQLite):

```sql
WITH RECURSIVE lineage(agent_id, depth) AS (
  SELECT ? AS agent_id, 0 AS depth
  UNION ALL
  SELECT json_extract(e.payload, '$.agent_id') AS agent_id, lineage.depth + 1
  FROM session_entries e
  JOIN lineage ON json_extract(e.payload, '$.parent_agent_id') = lineage.agent_id
  WHERE e.kind = 'thread_create' AND lineage.depth < 10
)
SELECT DISTINCT agent_id FROM lineage WHERE agent_id IS NOT NULL;
```

(Exact column names adjusted to match existing `session_entries` schema; see S09 for column shape.)

## Event bridge (src/subagent/event-bridge.ts)

```ts
export function attachSubagentEventBridge(
  parent: AgentRuntime,
  sub: AgentRuntime,
  handle: SubagentHandle,
): { detach: () => void }
```

Mechanism: `sub.deps.emit` is set at construction to a wrapper closure that:
1. Applies the original emit (sub's own RPC if any).
2. Tags the event with `{subagent_id, subagent_thread_id, parent_agent_id}` fields merged **after** the source event so the inner `type` survives.
3. Walks the lineage chain (`parent.parentAgentId`, grandparent, ...) and invokes each ancestor's `deps.emit` with the tagged event. Lineage cap 10 as defense-in-depth.
4. Updates `handle.last_event_at` on every event.
5. On `turn_end` or `turn_halted`: updates `handle.status`, appends `{kind: "subagent_end"}` on **parent** thread, fires `SubagentStop` hook.

Cleanup: `detach()` removes bridge hooks; called by `PruneSubagent` or on terminal.

## Worktree lifecycle (src/subagent/worktree.ts)

```ts
export async function createWorktree(opts: {
  parentCwd: string;
  worktreePath: string;      // relative to parentCwd
  base?: string;             // default "HEAD"
}): Promise<{ absolutePath: string }>

export async function removeWorktree(opts: {
  parentCwd: string;
  worktreePath: string;
  force?: boolean;
}): Promise<void>

export async function detectWorktreeConflict(opts: {
  parentCwd: string;
  worktreePath: string;
}): Promise<{ conflict: boolean; reason?: "path_exists" | "registered" | "dirty_head" }>
```

Shells out `git worktree add <path> <base>` / `git worktree remove --force <path>`. If
`git worktree list --porcelain` already contains the path, or if `path` exists
on disk, returns `EWORKTREE_CONFLICT` before mutating state.

**Test guard:** when `git worktree` is unavailable (CI/test env without git),
the test file uses `describe.skip` and notes in the advisor log. Production
callers receive `EWORKTREE_UNAVAILABLE`.

## Runtime surface (src/runtime.ts additions)

New private state:

```ts
private _subagents: Map<string, {
  handle: SubagentHandle;
  runtime: AgentRuntime;
  detach: () => void;
  terminalResolvers: Array<(h: SubagentHandle) => void>;
}> = new Map();
```

New methods (full signatures in plan):
- `spawnSubagent(args): Promise<SubagentHandle>`
- `sendMessage(args): Promise<{delivered: true, status: SubagentStatus, last_event_at?: string}>`
- `waitSubagent({subagent_id, timeout_ms?}): Promise<SubagentHandle>`
- `abortSubagent({subagent_id, reason?}): Promise<void>`
- `listSubagents({scope?}): SubagentHandle[]`
- `pruneSubagent({subagent_id, remove_worktree?}): void`
- `getSubagent({subagent_id}): SubagentHandle | null`
- `_walkLineage(): string[]` (descendants of **this** runtime's agent_id)

Existing method extensions:
- `abort(reason)`: after existing cleanup, iterate `_subagents.values()` and recursively call `runtime.abort(reason)` on each; then append `subagent_aborted` entries per descendant.
- `setThreadId(newThreadId)`: after existing resets, call `walkSubagentsFromSessionStore(newThreadId)` and emit `subagent_resumable` for each non-terminal spawn without a matching end entry. Rebuild `_subagents` map with stub handles (no live runtime) marked `needs_resume: true`.

## Tasks lineage walk swap (S11 backlog closure)

`_cancelSubagentTasksOnAbort` currently cancels any in_progress task with
`assignee_agent_id !== this._agentId` in the same thread. S12 replaces this
with:

```ts
const lineageIds = new Set(this._walkLineage());
// _walkLineage returns all descendant agent_ids via walkAgentLineage CTE.
for (const t of this._activeTasks.values()) {
  if (t.status !== "in_progress") continue;
  if (!lineageIds.has(t.assignee_agent_id)) continue;   // only cancel lineage-owned work
  await this.taskUpdate({task_id: t.task_id, status: "cancelled", metadata_patch: {cancel_reason: "parent_abort"}}, this._agentId);
}
```

S11's SC#17 integration test (parent-abort cancels subagent-owned task) must
remain green post-swap. This is PRP SC#25.

## Tools (src/tools/subagent.ts)

Thin wrappers mirroring S10 `plan-mode.ts` / S11 `tasks.ts` pattern. Each tool:
- Resolves late-bound `runtime` via accessor.
- Validates gate (`settings.subagent.enabled`).
- Invokes the corresponding runtime method with `agent_id = runtime.agentId`.
- Returns ToolResult with `state_delta`.

Tools: `SpawnSubagent`, `SendMessage`, `AbortSubagent`, `ListSubagents`.
`WaitSubagent`, `PruneSubagent`, `GetSubagent`, `SubscribeSubagentStream` — RPC-only.

Permission classification: all four tool names short-circuit through
`PermissionManager.classify` as `"agent-scoped"` (mirrors plan-mode tools —
don't run them through the normal allow/deny gate; they're meta-tools).

## System-prompt hinting (src/nodes/system-prompt-builder.ts)

Extend banner injection:
- If `state.agent_role === "subagent"`: append a `## Subagent Context` block with the text in the PRP, listing the allowlisted tool names (first 10) and `parent_agent_id`.
- If `state.agent_role === "coordinator"`: append a `## Coordinator Context` block with `coordinator_cap` (from settings; S14 populates, S12 uses default 30).
- Cache key fingerprint includes `agent_role` + `parent_agent_id` presence boolean + allowlist-hash (first 16 chars of sha256 of sorted tool names).

## RPC (src/modes/rpc.ts)

Eight new handlers in `createRpcHandlers`:
`spawn_subagent`, `send_message`, `wait_subagent`, `abort_subagent`,
`list_subagents`, `prune_subagent`, `get_subagent`, `subscribe_subagent_stream`.

New `RpcContext` hooks: `onSpawnSubagent`, `onSendMessage`, `onWaitSubagent`,
`onAbortSubagent`, `onListSubagents`, `onPruneSubagent`, `onGetSubagent`,
`onSubscribeSubagentStream`. `wireRpcContext` maps each to runtime methods.

New event types (streaming): `subagent_spawned`, `subagent_backgrounded`,
`subagent_message_sent`, `subagent_message_received`, `subagent_turn_started`,
`subagent_turn_ended`, `subagent_aborted`, `subagent_pruned`,
`subagent_worktree_finalizable`, `subagent_resumable`.

## Error taxonomy (new error codes; extend src/types.ts error union)

- `EAGENT_TOOLS_ESCALATION` — allowlist asks for tool parent doesn't have.
- `EPERMISSION_ESCALATION` — permission_mode widens.
- `ESUBAGENT_CAP` — max_concurrent_direct exceeded.
- `ESUBAGENT_DEPTH` — max_lineage_depth exceeded.
- `ESUBAGENT_NOT_FOUND` — subagent_id not in map.
- `ESUBAGENT_TERMINAL` — operation on already-terminal subagent.
- `ESUBAGENT_RUNNING` — prune on non-terminal.
- `EWORKTREE_CONFLICT` — path collision.
- `EWORKTREE_UNAVAILABLE` — git worktree not available (env).
- `EHOOK_BLOCKED` — SubagentStart vetoed (reuse existing code).

## Observability (B-9)

Parent RPC receives live-streamed subagent events. The bridge re-emits every
subagent `deps.emit(...)` call into every ancestor's `deps.emit`. No file
harvest. Sub-subagent events traverse the full lineage chain.

## Crash-resume contract

- Spawn writes `thread_create` + `subagent_spawn` **before** constructing
  runtime. If construction throws, append `subagent_end` with
  `halt_reason: "spawn_failed"` and rethrow.
- Terminal (turn_halted final, explicit abort) appends `subagent_end`.
- Resume surface: `setThreadId` on the **parent** thread detects spawns
  without ends and fires `subagent_resumable` events. Auto-resume is not
  attempted (OQ-10).

## Invariants

1. Subagent runtime is a full `AgentRuntime` instance — not a "task inside parent".
2. `PermissionManager` instance per runtime; no sharing.
3. `HooksEngine` instance per runtime (forked config).
4. `ToolHost` instance per runtime (narrowed allowlist).
5. `DispatchDriver` shared across all runtimes (multi-provider routing state is per-provider, not per-agent).
6. `SessionStore` shared (one DB); thread ids distinct; `parent_thread_id` link walked by lineage CTE.
7. Event bubbling walks lineage on emit (not a per-event subscription the bridge needs to maintain across resumes).
8. `parent.abort()` propagates via `_walkLineage()` (SessionStore-derived); matches S11's intent, now with real recursion.
9. Allowlist default-strip includes recursive-spawn primitives; explicit opt-in required to nest beyond one level via tools (RPC path always open).
10. N=3 integration test validates isolation + cascade invariants at depth.

## Non-goals

- Topologies (fan-out/sequential/debate/race) — S13.
- Worktree merge semantics — S13.
- Coordinator-restricted tool profiles — S14.
- Scratchpad sharing — S14.
- Subagent pooling.
- Remote / cross-machine subagents.

## S12a Narrowing (2026-04-12)

This spec was originally scoped for the full S12. Per `clean-room/parity/s12a-prp.md`, the slice is narrowed to S12a; the following work is deferred to S12b:

- **Worktree execution mode** — `execution_mode: "worktree"` returns `ENOT_IMPLEMENTED_YET`; no `git worktree` subprocess. `src/subagent/worktree.ts` not created. T7 (worktree module) deferred.
- **Crash-resume reconstruction** — `walkSubagentsFromSessionStore` is implemented for `list_subagents({scope: "lineage"})` but `setThreadId` does NOT surface `subagent_resumable` events on resume. Spawn records remain in SessionStore for future reconstitution.
- **Auto-background timer** — `auto_background_after_ms` arg accepted but no-op; sync mode blocks until `timeout_ms` or `turn_end`. `subagent_backgrounded` event + `status: "backgrounded"` remain reserved.
- **`PruneSubagent` with `remove_worktree: true`** — accepts flag, returns `ENOT_IMPLEMENTED_YET` on worktree cleanup.

Everything else in this spec lands in S12a including: spawn (sync + async), tool allowlist + permission narrowing, event bubbling + lineage dual-emit, lineage walk via SQL recursive CTE, abort propagation, SendMessage / WaitSubagent / AbortSubagent / ListSubagents / PruneSubagent / GetSubagent, caps, SubagentStart hook veto, system-prompt banners, **S11 `_cancelSubagentTasksOnAbort` swap to real walk**, and the N=3 integration test.

Deferred SCs (scheduled for S12b): #7 (auto-background timeout), #18 (prune+remove_worktree), #19 (worktree spawn), #20 (worktree conflict), #24 (crash-resume reconstructable).

## S12-minimal Narrowing (2026-04-12)

Further narrowed per `clean-room/parity/s12-minimal-prp.md`. After T1 (types+channels), T2s (CTE), T3s (fork helpers) landed on the slice branch, the remaining scope closes with a minimal end-to-end loop:

- **Ships:** `SpawnSubagent` (sync only) + `AbortSubagent` tools + RPCs; allowlist enforcement; permission narrowing validation; event bubbling parent←subagent (direct tag only); parent abort propagates via real CTE `walkAgentLineage`; S11 `_cancelSubagentTasksOnAbort` swap to real walk; SubagentStart hook veto; caps (`max_concurrent_direct`, `max_lineage_depth`); system-prompt banner; N=2 integration test (parent → ONE subagent).
- **Defers to S12-extended:** `execution_mode: "async"` → `ENOT_IMPLEMENTED_YET`; `SendMessage`, `WaitSubagent`, `ListSubagents`, `PruneSubagent`, `GetSubagent` RPCs+tools not registered; grandparent dual-emit; N=3 test.
- **Defers to S12b (unchanged):** worktree mode; crash-resume; auto-background timer.

Task ordering continues at T4m → T12m. See `s12-minimal-prp.md` for the 12 SCs and test breakdown (~18 new tests).
