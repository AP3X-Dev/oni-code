# S12 Implementation Plan

_PRP: `clean-room/parity/s12-prp.md`. Spec: `docs/superpowers/specs/2026-04-12-s12-subagent-foundation.md`. Slice branch: `feat/parity-v0.2-s12-subagent-foundation`. Umbrella: `feat/coding-agent-parity-v0.2`._

## Pre-survey

Before T1, read:
- `src/types.ts` — `SessionEntryKind` union; `Settings` tree; `AgentRole`, `PermissionMode`, `PermissionRule`; error-code union.
- `src/state.ts` — channel declarations; reducer patterns for lastValue numeric channels.
- `src/defaults.ts` — settings defaults scaffold (S11 `tasks`, S09 `checkpoint`, S07 `skills` are the most recent examples).
- `src/session-store.ts` — `appendEntry`, `entries`, `getLeaf`, `thread_create` column shape; existing SQL prepared statements.
- `src/hooks/types.ts` + `src/hooks/engine.ts` — `HookEventName`; how `SubagentStart`/`SubagentStop`/`SubagentMessage` were declared in S06 (still unconsumed); engine config shape.
- `src/permissions/manager.ts` — rule-source precedence; how classification short-circuits; constructor vs settings layout.
- `src/runtime.ts` — constructor deps + `agent_role`/`parent_agent_id` plumbing from S01; `abort()`; `setThreadId()`; existing `_activeTasks` + `_cancelSubagentTasksOnAbort` (the S11 approximation being swapped).
- `src/tools/plan-mode.ts` + `src/tools/tasks.ts` — late-bound runtime accessor + settings-gate pattern for new tools.
- `src/tools/index.ts` — registration gate pattern.
- `src/modes/rpc.ts` — `RpcContext` + `createRpcHandlers` + `wireRpcContext`.
- `src/nodes/system-prompt-builder.ts` + `src/system-prompt-cache.ts` — banner injection + cache key factors (S07 skills, S10 plan-mode, S11 active-tasks are the model).
- `test/integration/slice-11-tasks.test.ts` — N=2 scripted-driver harness + real-SessionStore pattern.
- `test/integration/slice-06-hooks.test.ts` — HooksEngine test style for veto semantics.
- `test/integration/slice-09-checkpoint.test.ts` — thread-switch + resume test pattern.

## Task Ordering

### T1 — Types, settings, state channels

**Files:** `src/types.ts`, `src/defaults.ts`, `src/state.ts`, `src/hooks/types.ts`
**Work:**
- Extend `SessionEntryKind` with `thread_create`, `subagent_spawn`, `subagent_message`, `subagent_end`, `subagent_aborted`.
- Add `SubagentStatus`, `SubagentExecutionMode`, `SubagentHandle`, `SpawnSubagentArgs`, `SubagentSettings` types per spec.
- Extend `Settings` with `subagent?: SubagentSettings`.
- Add error-code union members: `EAGENT_TOOLS_ESCALATION`, `EPERMISSION_ESCALATION`, `ESUBAGENT_CAP`, `ESUBAGENT_DEPTH`, `ESUBAGENT_NOT_FOUND`, `ESUBAGENT_TERMINAL`, `ESUBAGENT_RUNNING`, `EWORKTREE_CONFLICT`, `EWORKTREE_UNAVAILABLE`.
- Confirm S06 already declared `SubagentStart`/`SubagentStop`/`SubagentMessage`; if not, add.
- Add state channels `subagents_running: number` (lastValue, default 0), `subagents_total: number` (lastValue, default 0).
- Defaults in `defaults.ts`:
  ```ts
  subagent: {
    enabled: true,
    max_concurrent_direct: 5,
    max_lineage_depth: 3,
    default_timeout_ms: 600_000,
    default_auto_background_ms: 15_000,
    send_message_wait_ms: 120_000,
    inherit_hooks: true,
    inherit_permissions: true,
    strip_tools_by_default: ["SpawnSubagent", "EnterPlanMode", "ExitPlanMode"],
    worktree_base_path: ".oni/worktrees",
    worktree_auto_prune_on_merge: false,
  }
  ```

**Acceptance:** `npm run typecheck` green; existing graph + runtime tests still green.

### T2 — SessionStore extensions (TDD)

**Files:** `test/session-store/lineage.test.ts` (new, 4 cases), `src/session-store.ts`
**Work:**
- Tests first:
  1. `listChildThreads(parent)` with zero children → [].
  2. `listChildThreads(parent)` with 2 `thread_create` children → both thread ids.
  3. `walkAgentLineage(root)` for parent → sub → sub-sub chain → [root, sub, sub-sub] (order DFS).
  4. `walkAgentLineage` caps at depth 10 (synthesize deeper chain).
- Implement `listChildThreads` and `walkAgentLineage` using SQL CTE per spec.
- Add any new prepared statements; keep existing query interface intact.

**Acceptance:** T2 tests pass; existing session-store tests pass.

### T3 — PermissionManager.fork + HooksEngine.fork (TDD)

**Files:** `test/permissions/fork.test.ts` (new, 4 cases), `test/hooks/fork.test.ts` (new, 3 cases), `src/permissions/manager.ts`, `src/hooks/engine.ts`
**Work:**
- Permission tests first:
  1. `fork({settings, rules_patch})` returns new instance; patch rules present with source "spawn"; parent rules preserved.
  2. `fork({settings, mode_override: "plan"})` parent mode "interactive" → child mode "plan"; `evaluate` on write returns plan-mode short-circuit.
  3. `fork({settings, mode_override: "allow"})` parent mode "interactive" → throws `EPERMISSION_ESCALATION`.
  4. Mutating child manager does not affect parent manager rules/state.
- Hook tests first:
  1. `fork()` returns independent engine with same config.
  2. Installing a handler on child does not fire on parent.
  3. `fork({inherit: false})` returns empty-config engine.
- Implement `.fork` methods per spec.

**Acceptance:** T3 tests pass; existing permission + hook tests pass.

### T4 — Subagent spawn module (TDD)

**Files:** `test/subagent/spawn.test.ts` (new, 6 cases), `src/subagent/spawn.ts` (new), `src/subagent/handle.ts` (new), `src/subagent/index.ts` (new barrel)
**Work:**
- Tests use real SessionStore + real PermissionManager + scripted driver; construct parent runtime, call `spawnSubagent`, inspect handle + state channels + SessionEntries.
- Tests first:
  1. Basic async spawn → `thread_create` + `subagent_spawn` entries written; handle returned with status "running"; `subagents_running === 1`, `subagents_total === 1`.
  2. State isolation: subagent.agentId !== parent.agentId; subagent.parentAgentId === parent.agentId; subagent.agentRole === "subagent".
  3. Allowlist restricts ToolHost: spawn with `tool_allowlist: ["read_file"]` → subRuntime.toolHost has only `read_file`; invoking `write_file` returns `EUNKNOWN_TOOL`.
  4. Allowlist escalation rejected: parent lacks `write_file` in its ToolHost → spawn with `tool_allowlist: ["write_file"]` → `EAGENT_TOOLS_ESCALATION`; no entries written.
  5. Permission mode narrowing: parent "interactive" → `permission_mode: "allow"` → `EPERMISSION_ESCALATION`.
  6. Max_concurrent_direct cap: spawn 6th direct → `ESUBAGENT_CAP`.
- Implement `spawnSubagent(runtime, args)` in `src/subagent/spawn.ts` per spec; validate → hooks → SessionEntries → runtime construction → event bridge → initial prompt kick-off; return handle.
- Implement `SubagentHandle` factory + `isTerminal(status)` predicate in `handle.ts`.

**Acceptance:** T4 tests pass.

### T5 — Event bridge (TDD)

**Files:** `test/subagent/event-bridge.test.ts` (new, 3 cases), `src/subagent/event-bridge.ts` (new)
**Work:**
- Tests first:
  1. Bubbling: sub emits `tool_call_start` → parent's emit called with `{type: "tool_call_start", ..., subagent_id, subagent_thread_id, parent_agent_id}`.
  2. Lineage dual-emit: grandparent → parent → sub. Sub emits → both parent AND grandparent emits called; sub's own emit called once (idempotent).
  3. Cleanup on terminal: sub emits `turn_halted` with final halt_reason → bridge appends `subagent_end` on parent thread; handle status → "completed"; subsequent sub emits still bubble (bridge stays attached until prune).
- Implement `attachSubagentEventBridge`.

**Acceptance:** T5 tests pass.

### T6 — Lineage walk + crash-resume (TDD)

**Files:** `test/subagent/lineage.test.ts` (new, 4 cases), `src/subagent/lineage.ts` (new)
**Work:**
- Tests first:
  1. `walkLineage(runtime)` with 2-deep lineage → [parent_id, sub_id, subsub_id].
  2. `walkSubagentsFromSessionStore(thread_id)` with 3 spawns (1 with end) → 2 resumable handles + 1 completed handle.
  3. Crash-resume: spawn sub then drop runtime; construct new parent runtime with `setThreadId(parent_thread)` → `subagent_resumable` event fires.
  4. Lineage-depth cap: attempting spawn at depth 4 → `ESUBAGENT_DEPTH`.
- Implement `walkLineage`, `walkSubagentsFromSessionStore` in `src/subagent/lineage.ts` (delegates to SessionStore CTE).

**Acceptance:** T6 tests pass.

### T7 — Worktree module (TDD; guarded)

**Files:** `test/subagent/worktree.test.ts` (new, 3 cases), `src/subagent/worktree.ts` (new)
**Work:**
- Guard: `describe.skip` when `git worktree --help` exits non-zero. Note in advisor log.
- Tests first:
  1. `createWorktree({parentCwd, worktreePath: ".oni/worktrees/wt1"})` → `git worktree list` includes the absolute path.
  2. Conflict: pre-existing path → `{conflict: true, reason: "path_exists"}`.
  3. Prune: create + `removeWorktree({force: true})` → `git worktree list` no longer includes.
- Implement `createWorktree` / `removeWorktree` / `detectWorktreeConflict` using child_process.execFile with `{cwd: parentCwd}`.

**Acceptance:** T7 tests pass (or skipped with advisor-log note).

### T8 — Runtime surface methods (TDD)

**Files:** `src/runtime.ts`, extend `test/subagent/spawn.test.ts` with lifecycle cases
**Work:**
- Implement on AgentRuntime:
  - Private: `_subagents: Map<>`; `_walkLineage()` delegating to `walkAgentLineage(this._agentId)`.
  - Public: `spawnSubagent`, `sendMessage`, `waitSubagent`, `abortSubagent`, `listSubagents`, `pruneSubagent`, `getSubagent`.
  - Extend `abort()`: after existing cleanup, for each entry in `_subagents`, call `runtime.abort(reason)`; append `subagent_aborted` entries.
  - Extend `setThreadId()`: detect resumable subagents via `walkSubagentsFromSessionStore` + emit `subagent_resumable` per handle.
  - **S11 backlog closure:** rewrite `_cancelSubagentTasksOnAbort` to use `_walkLineage()` lineage-id set (PRP SC#25).
- Tests (lifecycle, added to `test/subagent/spawn.test.ts` or new `test/subagent/runtime.test.ts`):
  1. `sendMessage` enqueues into sub's followUp queue.
  2. `waitSubagent` blocks until terminal; resolves with handle.
  3. `abortSubagent` → sub.abort called; `subagent_aborted` entry + event; handle status "aborted".
  4. `abort()` on parent → descendant aborted.
  5. `listSubagents({scope: "direct"})` vs `{scope: "lineage"}`: parent→sub→subsub. Direct=1, Lineage=2.
  6. `pruneSubagent` on terminal → handle removed from map; event fires.
  7. **S11 backlog:** parent → sub with in_progress task assigned to sub → parent.abort() → task.status === "cancelled" (validates real-walk swap).

**Acceptance:** typecheck green; all runtime + subagent tests pass.

### T9 — Tools (TDD — integration)

**Files:** `src/tools/subagent.ts` (new), `src/tools/index.ts`, `src/permissions/manager.ts` (classify extension), extend `test/integration/slice-12-subagent.test.ts`
**Work:**
- Implement `makeSpawnSubagentTool`, `makeSendMessageTool`, `makeAbortSubagentTool`, `makeListSubagentsTool` mirroring S11 tasks.ts pattern.
- Register behind `settings.subagent.enabled` in `tools/index.ts` with `subagentRuntime` + `subagentGetSettings` accessors.
- Extend `PermissionManager.classify` to short-circuit on subagent tool names (agent-scoped).
- Integration tests (SC #1, #3, #4, #5, #23, #26):
  1. SC#1: Parent runs `SpawnSubagent` tool → `subagent_spawned` event; handle in map.
  2. SC#3: Tool path allowlist restriction.
  3. SC#4: Tool path allowlist escalation rejected.
  4. SC#5: Tool path permission mode narrowing rejected.
  5. SC#23: SubagentStart hook veto → `EHOOK_BLOCKED`; no handle; no SessionEntry.
  6. SC#26: Streaming — parent RPC receives ≥5 intermediate subagent events before terminal.

**Acceptance:** T9 tests pass.

### T10 — RPC commands + equivalence (TDD)

**Files:** `src/modes/rpc.ts`, extend `test/integration/slice-12-subagent.test.ts`
**Work:**
- Implement 8 RPC handlers per spec: `spawn_subagent`, `send_message`, `wait_subagent`, `abort_subagent`, `list_subagents`, `prune_subagent`, `get_subagent`, `subscribe_subagent_stream`.
- Extend `RpcContext` + `wireRpcContext`.
- Integration tests (SC #6, #7, #8, #11, #12, #13, #16, #17):
  1. SC#6: `execution_mode: "sync"` + quick turn_end → tool returns inline with result.
  2. SC#7: Sync + `auto_background_after_ms: 500` + long-running → `subagent_backgrounded`.
  3. SC#8: Async → immediate return.
  4. SC#11: `send_message` → sub's followUp queue.
  5. SC#12: `send_message({wait: true})` → blocks.
  6. SC#13: `wait_subagent` blocks until terminal.
  7. SC#16: List scope direct vs lineage.
  8. SC#17: Prune on terminal → handle removed.

**Acceptance:** T10 tests pass.

### T11 — Worktree spawn integration (TDD; guarded)

**Files:** extend `test/integration/slice-12-subagent.test.ts`
**Work:**
- Gated on git-worktree availability (skip if absent).
- Tests (SC #18, #19, #20):
  1. SC#19: `execution_mode: "worktree"` + path → `git worktree list` includes it; subagent cwd is the worktree path.
  2. SC#20: Worktree conflict → `EWORKTREE_CONFLICT`; no side effects.
  3. SC#18: Prune with `remove_worktree: true` on terminal → worktree removed; no uncommitted files left.

**Acceptance:** T11 tests pass (or skipped with note).

### T12 — N=3 + system prompt + full verification (TDD)

**Files:** extend `test/integration/slice-12-subagent.test.ts`, `src/nodes/system-prompt-builder.ts`, `src/system-prompt-cache.ts`, `src/main.ts`
**Work:**
- System prompt banner + cache key extension per spec.
- N=3 integration test (SC #10, #14, #15, #22, #27):
  1. SC#22: lineage-depth cap at 3 → 4th level spawn → `ESUBAGENT_DEPTH`.
  2. SC#10: Sub-subagent event bubbles to both sub and grandparent (assert both emits called with correct subagent_id).
  3. SC#14: Abort at sub level → sub-sub also aborted.
  4. SC#15: Parent.abort() → every descendant in lineage aborted.
  5. SC#27: Full N=3 invariants (independent state, permission isolation, event bubbling, abort cascade).
- Wire runtime subagent methods into main.ts; wire RPC→runtime.
- Full verification:
  ```
  cd packages/coding-agent && npm run typecheck && npm run lint && npm test && npm run build
  node dist/cli.js -p "respond PONG" --model openai/gpt-4o-mini
  ```
  Plus subagent smoke: parent spawns sync read-only subagent that runs `ls` and returns summary.

**Acceptance:** all green. Target ~985+1 tests (954+1 + ~30).

## Execution notes

- Strict order; typecheck between tasks.
- TDD on T2, T3, T4, T5, T6, T7, T8, T9, T10, T11, T12.
- No scope creep. `[S12-adjacent]` items → `clean-room/parity/NOTES.md`.
- NO push / PR / master / force-add.
- S04 Windows fs flakes accepted pre-existing — don't fix.
- Commit per task with `feat(subagent): S12 TN <summary>`. Run the slice's branch only.
- Integration tests use **real** N=3 runtime spawns — no mocking runtime construction. Scripted drivers are fine.
- Worktree tests guarded; note in advisor log if skipped in CI.

## Post-implementation

1. All tests green.
2. Write `clean-room/parity/s12-summary.md` on disk (NOT tracked).
3. `git checkout feat/coding-agent-parity-v0.2 && git merge --no-ff feat/parity-v0.2-s12-subagent-foundation`.
4. Delete slice branch.
5. Commit advisor log on umbrella: `docs(s12): advisor decision log for autonomous run`.

## S12a Narrowing (2026-04-12)

Scope narrowed per `clean-room/parity/s12a-prp.md`. Task ordering for S12a resumes at T2 as **T2s** and continues through **T12s**:

- **T2s** — SessionStore SQL extensions + `walkAgentLineage` CTE (TDD).
- **T3s** — PermissionManager.fork + HooksEngine.fork (TDD).
- **T4s** — Subagent spawn module (sync + async only; worktree path returns `ENOT_IMPLEMENTED_YET`).
- **T5s** — Event bridge (bubbling + lineage dual-emit + cleanup).
- **T6s** — Lineage walk integration (abort cascade + list_subagents scope:lineage). Crash-resume deferred — `walkSubagentsFromSessionStore` exists for lineage scope listing but NOT wired into `setThreadId`.
- **T7s** — Runtime surface methods (spawn/send_message/wait/abort/list/prune/get). No worktree path; no auto-background timer.
- **T8s** — Tools registration + permission short-circuit (integration on live graph).
- **T9s** — RPC commands (8 RPCs; worktree-specific responses return `ENOT_IMPLEMENTED_YET`).
- **T10s** — S11 lineage walk swap + closure verification test.
- **T11s** — Full integration coverage incl. N=3 + main.ts wiring.
- **T12s** — Smoke + final verification + advisor log update + merge.

**Deferred T-tasks (S12b):** original T7 (worktree module); the `setThreadId` + `subagent_resumable` portion of T8; crash-resume-specific portion of T6; worktree integration T11 cases.

Expected test delta: **+~20** (down from original +~30 because worktree/resume tests deferred). Final target: **~975+1**.

## S12-minimal Narrowing (2026-04-12)

Further narrowed per `clean-room/parity/s12-minimal-prp.md`. T1+T2s+T3s already landed; remaining tasks retuned as **T4m–T12m**:

- **T4m** — Subagent spawn module (`src/subagent/spawn.ts`, `handle.ts`); state isolation, permission narrowing, allowlist subset check (~5 unit tests).
- **T5m** — Event bridge (`src/subagent/event-bridge.ts`); parent-tagged emit + cleanup on terminal (~3 unit tests).
- **T6m** — Runtime surface: `spawnSubagent`, `abortSubagent`, `_walkLineage`, `_subagents`; abort propagation (~4 unit tests).
- **T7m** — S11 closure: swap `_cancelSubagentTasksOnAbort` to `_walkLineage` + new real-walk verification test (~2 tests).
- **T8m** — Tools (SpawnSubagent, AbortSubagent) + RPCs registered + live-graph integration (~2 tests).
- **T9m** — System-prompt banner + cache key factor `agent_role` (~1 test).
- **T10m** — N=2 full integration (parent → subagent) covering SC 1-9 (~1 scenario).
- **T11m** — main.ts wiring + smoke.
- **T12m** — Advisor log + merge.

**Scope deferred to S12-extended:** async mode, SendMessage/WaitSubagent/List/Prune/Get, grandparent dual-emit, N=3 test. **Deferred to S12b (unchanged):** worktree, crash-resume, auto-bg timer.

Expected test delta: **+~18** (down from S12a's +~20). Target: **~985 green**.
