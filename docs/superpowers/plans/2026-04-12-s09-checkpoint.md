# S09 Implementation Plan

_PRP: `clean-room/parity/s09-prp.md`. Spec: `docs/superpowers/specs/2026-04-12-s09-checkpoint.md`. Slice branch: `feat/parity-v0.2-s09-checkpoint`._

## Pre-survey

Before T1, read:
- `src/types.ts` — `SessionEntryKind` union, `SessionEntry` shape, `Settings` tree, existing `QueuedItem` if present.
- `src/session-store.ts` — `appendEntry`, `entries`, `getLeaf`, `listThreadIds` (confirm it exists or add); how queries are parameterized.
- `src/runtime.ts` — `steer`, `followUpMsg`, `drainQueues`, `setThreadId`, construction flow, `emitDirect` availability, `state.agent_id` access.
- `src/nodes/tool-executor.ts` — where tool results merge into state (the point to call emitCheckpoint).
- `src/modes/rpc.ts` — RPC handler registration pattern; `requireGraphHook` pattern.
- `src/defaults.ts` — Settings defaults structure.

## Task Ordering

### T1 — Types + settings + defaults

**Files:** `src/types.ts`, `src/defaults.ts`
**Work:**
- Extend `SessionEntryKind` union with `queue_enqueue`, `queue_drain`, `checkpoint`.
- Define `InterruptedTurnReport`, `ResumeStrategy`, `ResumeResult` exported types.
- Extend `Settings.checkpoint = {enabled, every_n_tool_results, detection_on_startup}`.
- Extend `Settings.queue_durability = {enabled}`.
- Apply defaults per spec.
**Acceptance:** typecheck green.

### T2 — SessionStore queue persistence (TDD)

**Files:** `test/session-store/queue-persistence.test.ts` (new, ~6 cases), `src/session-store.ts`
**Work:**
- Tests first: `getActiveQueue` with empty store; enqueue-only; enqueue + partial drain; full drain; per-queue isolation; per-thread isolation.
- Implement `getActiveQueue(thread_id, queue)` — walk entries, collect enqueued minus drained by id, preserve enqueue order.
- Add `listThreadIds()` helper if not already present (used later by detection).
**Acceptance:** T2 passes.

### T3 — SessionStore checkpoint helpers (TDD)

**Files:** `test/session-store/checkpoint.test.ts` (new, ~4 cases), `src/session-store.ts`
**Work:**
- Tests first: `getLastCheckpoint` returns most recent; returns null when none; monotonic turn_index; state_hash field present in returned payload.
- Implement `getLastCheckpoint(thread_id)` — `SELECT ... WHERE kind='checkpoint' ORDER BY id DESC LIMIT 1`.
- Implement `getToolCallByUseId(thread_id, tool_use_id)` — walk message entries, find tool_use block with matching id; return entry + extracted name/args.
**Acceptance:** T3 passes.

### T4 — Interrupted turn detection (TDD)

**Files:** `test/session-store/interrupted-turn-detection.test.ts` (new, ~6 cases), `src/session-store.ts`
**Work:**
- Tests first per Success Criteria 7-9 + multi-thread isolation case + no-turn-start case + multi-orphan case.
- Implement `detectInterruptedTurns({thread_id?})` per spec algorithm:
  - For each thread (or single), find most recent turn_start.
  - Collect tool_use and tool_result ids since turn_start.
  - If no turn_end / halt and orphan tool_use exists → build report.
  - Include `last_checkpoint_id`, `last_checkpoint_at`, `enqueued_messages_since_checkpoint`.
  - Multi-orphan surfaces with marker (exotic; halt caller).
**Acceptance:** T4 passes.

### T5 — Runtime queue persistence (TDD)

**Files:** `test/integration/slice-09-checkpoint.test.ts` (new — start with 4 cases), `src/runtime.ts`
**Work:**
- Tests first:
  1. Enqueue steering message → reload SessionStore + construct new runtime → in-memory queue rebuilt + `queue_update` fires.
  2. Enqueue 3 → drain → active empty after reload.
  3. Mid-turn abort preserves un-drained items (SC #4).
  4. `queue_durability.enabled: false` → in-memory only (SC #19).
- Implement `rebuildQueuesFromStore(threadId)`; call from constructor + `setThreadId`.
- Wire `steer` / `followUpMsg` to persist `queue_enqueue` entries before in-memory push.
- Wire `drainQueues` to persist `queue_drain` entry with the exact drained item_ids.
- Emit new events: `queue_enqueue_persisted`, `queue_drain_persisted`.
**Acceptance:** T5's 4 cases green; existing queue tests (if any) still green.

### T6 — Checkpoint emission wiring (TDD)

**Files:** extend `test/integration/slice-09-checkpoint.test.ts` (+3 cases), `src/nodes/tool-executor.ts`, `src/runtime.ts`
**Work:**
- Tests first:
  1. 3 tool calls in a turn → 3 checkpoint entries persisted (SC #5).
  2. `every_n_tool_results: 2` → 2 checkpoints after 5 tool calls (SC #6).
  3. `checkpoint.enabled: false` → no checkpoints.
- Extend `ToolExecutorNodeDeps` with `emitCheckpoint?: (info) => void`.
- Call `deps.emitCheckpoint?.(...)` after each tool result merges into state.
- Runtime supplies `emitCheckpoint` callback: computes `state_hash`, appends SessionEntry, emits `checkpoint_written` via `emitDirect`.
**Acceptance:** T6's 3 cases green.

### T7 — Interrupted turn runtime integration (TDD)

**Files:** extend `test/integration/slice-09-checkpoint.test.ts` (+2 cases), `src/runtime.ts`
**Work:**
- Tests first:
  1. Construct runtime on thread with orphan → `thread_resumable` event fires + `runtime.resumable === true` (SC #17).
  2. `detection_on_startup: false` → no detection, no event.
- Implement `maybeDetectInterrupted(threadId)` in constructor + setThreadId.
- Stash `resumeReport` on runtime instance.
**Acceptance:** T7's 2 cases green.

### T8 — Resume RPC (TDD)

**Files:** extend `test/integration/slice-09-checkpoint.test.ts` (+4 cases), `src/modes/rpc.ts`, `src/runtime.ts`, `src/main.ts`
**Work:**
- Tests first:
  1. `resume({strategy: "retry_tool"})` re-invokes orphan tool (SC #10).
  2. `resume({strategy: "abandon_tool"})` writes synthetic tool_result + turn_end (SC #11).
  3. `resume({strategy: "inspect"})` is read-only (SC #12).
  4. `list_interrupted_turns` enumerates across threads (SC #13).
- Implement `runtime.resume(strategy)` per spec.
- Register RPC handlers: `resume`, `list_interrupted_turns`.
- Wire through `onResume` hook in RPC context; main.ts connects runtime.resume.
- Emit `turn_resumed`.
**Acceptance:** T8's 4 cases green.

### T9 — Queue inspection + clear RPCs (TDD)

**Files:** extend `test/integration/slice-09-checkpoint.test.ts` (+2 cases), `src/modes/rpc.ts`, `src/runtime.ts`, `src/main.ts`
**Work:**
- Tests first:
  1. `list_queue` returns active state for thread (SC #14).
  2. `clear_queue` synthesizes drain without consuming (SC #15).
- Implement `runtime.clearQueue(queue)` — writes synthetic drain entry, clears in-memory, emits queue_update.
- Register RPC handlers: `list_queue`, `clear_queue` (via onClearQueue hook).
**Acceptance:** T9's 2 cases green.

### T10 — N=2 subagent isolation (TDD)

**Files:** extend `test/integration/slice-09-checkpoint.test.ts` (+1 case)
**Work:**
- Test first (SC #16): parent thread with steering + subagent thread with steering + orphan on parent → `detectInterruptedTurns()` reports parent only; subagent queues intact on reload.
- No implementation needed if T2/T4 isolation tests are correct; this is the N=2 integration proof.
**Acceptance:** T10 passes.

### T11 — Main.ts wiring

**Files:** `src/main.ts`, `src/runtime.ts`
**Work:**
- Wire `emitCheckpoint` into tool-executor deps when building the graph.
- Wire `onResume`, `onClearQueue` into RPC context.
- Verify existing `queue_update` emission is preserved.
**Acceptance:** typecheck green; existing smoke works.

### T12 — Full verification + smoke

**Work:**
```
cd packages/coding-agent && npm run typecheck && npm run lint && npm test && npm run build
node dist/cli.js -p "respond PONG" --model openai/gpt-4o-mini
```
All green. Target ~880+1 (848+1 before + ~28-32 new).
**Acceptance:** all green.

## Execution notes

- Strict order; typecheck between tasks.
- TDD on T2, T3, T4, T5, T6, T7, T8, T9, T10.
- No scope creep. `[S09-adjacent]` items to `clean-room/parity/NOTES.md`.
- NO push / PR / master / force-add summary.
- S04 Windows fs flakes are accepted pre-existing (per S08 Decision 12); do not try to fix.

## Post-implementation

1. All tests green.
2. Write `clean-room/parity/s09-summary.md` on disk (NOT tracked).
3. `git checkout feat/coding-agent-parity-v0.2 && git merge --no-ff feat/parity-v0.2-s09-checkpoint`.
4. Delete slice branch.
