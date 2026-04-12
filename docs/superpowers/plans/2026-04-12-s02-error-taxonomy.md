# S02 Implementation Plan

_PRP: `clean-room/parity/s02-prp.md`. Spec: `docs/superpowers/specs/2026-04-12-s02-error-taxonomy.md`. Slice branch: `feat/parity-v0.2-s02-error-taxonomy` (cut from `feat/coding-agent-parity-v0.2`). Execution: subagent-driven._

## Task Ordering

Each task fully green before next. TDD on behavior tasks.

### T1 — Type foundation

**Files:** `src/types.ts`, `src/tool-host.ts`
**Work:**
- Export `ToolResultClass` string-literal union (all 8 values).
- Extend `ToolResult` (or wherever the success/error shape lives) with `class?: ToolResultClass`.
- Extend `Settings` with `tools: {transient_retries, unrecoverable_error_patterns}` and `edit: {auto_rollback_on_test_fail, test_command, test_timeout_ms, test_cwd, max_ledger_bytes_per_file, preserve_ledger_turns}`.
**Acceptance:** typecheck green.

### T2 — Defaults

**Files:** `src/defaults.ts`
**Work:** Extend `defaultSettings()` with `tools.*` and `edit.*` defaults per spec.
**Acceptance:** typecheck green; existing settings tests pass.

### T3 — RollbackLedger unit tests (TDD)

**Files:** `test/rollback-ledger.test.ts` (new)
**Work:** Write 5 unit tests before any ledger code exists.

### T4 — RollbackLedger implementation

**Files:** `src/rollback-ledger.ts` (new)
**Work:** Implement `createRollbackLedger({maxBytesPerFile})` per spec — closure returning `{append, replay, clear, size, entriesFor}`. Replay writes `fs.writeFile` (or `fs.unlink` for absent-entries) + best-effort `fs.utimes`. Over-cap entries flagged and skipped in replay.
**Acceptance:** T3 unit tests all pass.

### T5 — Classification helper unit tests (TDD)

**Files:** `test/classification.test.ts` (new)
**Work:** Write 3 unit tests for `normalizeClass` / `classifyException`.

### T6 — Classification helpers

**Files:** `src/tool-classification.ts` (new) or inline in `tool-executor.ts`
**Work:** Implement:
- `normalizeClass(result: ToolResult): ToolResultClass` — pick explicit class, fallback `ok` on success, `recoverable` on !success.
- `classifyException(e: unknown, patterns: string[]): ToolResultClass` — match error message against patterns; return `unrecoverable` on match, `recoverable` otherwise.
**Acceptance:** T5 tests pass.

### T7 — Runtime ledger ownership

**Files:** `src/runtime.ts`
**Work:**
- Optional dep `rollbackLedger?: RollbackLedger`; default-create in constructor.
- Public accessor `runtime.rollbackLedger`.
- New method `rollbackTurn({agent_id?, turn_index?})` — throws if `inFlight`; resolves defaults; calls `ledger.replay`; appends `rollback` SessionStore entry; emits `tool_rolled_back` events; returns file list.
- `prompt()` start: if `settings.edit.preserve_ledger_turns === 0`, clear prior turn (`turn_index - 1`) for `agent_id`.
**Acceptance:** typecheck green.

### T8 — Edit / Write tool ledger hooks

**Files:** `src/tools/edit.ts`, `src/tools/write.ts`, `src/tools/index.ts` (for deps wiring)
**Work:**
- Deps addition: `rollbackLedger?: RollbackLedger`.
- Before file mutation: read current file (or detect absent), call `rollbackLedger.append(...)` with `agent_id` and `turn_index` from state. Continue with existing mutation.
- **Do NOT modify existing success/error semantics.** Only append to ledger; never throw from the hook.
**Acceptance:** typecheck green; existing edit/write tool tests pass.

### T9 — tool-executor classification + retry loop (TDD)

**Files:** `test/integration/slice-02-error-taxonomy.test.ts` (new — skeleton, 3 cases), then `src/nodes/tool-executor.ts`
**Work:** Write integration tests first:
- transient retry: scripted handler returns `class:"transient"` first N-1 attempts, `class:"ok"` on Nth → handler called N times, `tool_retry` events N-1 times, final classification ok
- recoverable pass-through: scripted handler throws "no match" error → no retry, model sees error, turn continues
- unrecoverable halt: scripted handler throws "EACCES directory" → classified unrecoverable, halt_reason set, routes to loop_halt

Then implement in tool-executor:
- Extract handler invocation into `invokeWithClass()` local function per spec pseudocode.
- Emit `tool_retry` per retry attempt.
- After invocation: if final class is `"unrecoverable"`, return `{halt_reason, halt_detail, aborted:true, pending_tools:[]}`.
- Otherwise proceed with existing `{messages:[toolMessage(...)], pending_tools:rest}`.

**Acceptance:** 3 integration cases pass.

### T10 — Auto-rollback wiring (TDD)

**Files:** extend `test/integration/slice-02-error-taxonomy.test.ts` (add 3 cases), then `src/nodes/tool-executor.ts`
**Work:** Write integration tests first:
- Auto-rollback fires on failing test: edit_file succeeds → test_command (scripted to exit 1) runs → ledger replayed → file pre-image restored → `tool_rolled_back` emitted → `rollback` SessionStore entry → current tool result overridden to `class:"unrecoverable"` → halt
- Auto-rollback does NOT fire on passing test: edit_file succeeds → test_command exits 0 → no rollback, no events, ledger retained
- Auto-rollback respects scope: runtime A edit, test fails → only A's ledger touched (runtime B's file unaffected)

Then implement:
- After successful `edit_file`, check both settings. If enabled, run `test_command` via BashController (reuse existing util; pass cwd from settings or `runtime.cwd`; timeout from settings).
- On non-zero exit (or timeout / spawn error): call `runtime.rollbackTurn({agent_id: state.agent_id, turn_index: state.turn_count})`, emit per-file `tool_rolled_back`, persist `rollback` entry, override current tool result.

**Acceptance:** 3 integration cases pass; previous tests remain green.

### T11 — rollback_turn RPC (TDD)

**Files:** extend `test/integration/slice-02-error-taxonomy.test.ts` (1 case), then `src/modes/rpc.ts`
**Work:** Test first:
- `rollback_turn` command called between turns → calls `runtime.rollbackTurn` → returns `{rolled_back_files}` → subsequent state shows files restored.

Then add command handler to RPC (additive; no existing command changes).

**Acceptance:** 1 test passes.

### T12 — N=2 concurrent runtime isolation test

**Files:** extend `test/integration/slice-02-error-taxonomy.test.ts` (1 case)
**Work:** Two AgentRuntimes with distinct `agent_id`, distinct ledgers (either injected separately or default-constructed via shared-module singletons? — spec says ledger is per-runtime, so each runtime has its own). Both edit different files. Rollback A: A's file restored, B's file unchanged. Assertions match PRP FR-14.

**Acceptance:** 1 test passes.

### T13 — halt_reason union extension

**Files:** `src/state.ts`, `src/nodes/loop-halt.ts`
**Work:**
- Extend `halt_reason` union type to include `"unrecoverable_error"`.
- `loop-halt` node payload accepts new reason (no structural change since detail is `Record<string, unknown>`).
- `runtime.ts`: extend the `halt_reason → turn_end.stop_reason` mapping to produce `"unrecoverable_error"` for that reason (keep `"halted"` for S01's values).

**Acceptance:** typecheck green; existing loop-halt tests pass; new S02 `unrecoverable` test (from T9) passes.

### T14 — SessionStore rollback kind

**Files:** `src/session-store.ts` (or `src/types.ts` if entry-kind union is there)
**Work:** Add `"rollback"` to entry-kind union (type-level only if already string-kinded at storage).
**Acceptance:** typecheck green; existing SessionStore tests pass.

### T15 — main.ts wiring

**Files:** `src/main.ts`
**Work:**
- Construct `rollbackLedger` once at startup using `settings.edit.max_ledger_bytes_per_file`.
- Pass into `AgentRuntime` AND into tool registrations (for edit_file, write_file handlers).
- Applies to print + RPC modes.
**Acceptance:** typecheck green; existing main smoke still works.

### T16 — full verification + smoke

**Work:**
- `npm run typecheck` clean
- `npm run lint` clean
- `npm test` — all 557+1 prior + ~12-14 new (5 unit + 3 classification + 8 integration) = ~570+1 green
- Build: `npm run build`
- Smoke: `node dist/cli.js -p "respond PONG" --model openai/gpt-4o-mini` → PONG
**Acceptance:** every check passes.

## Execution notes

- Tasks in order; mark complete only after acceptance criteria met.
- Between tasks: `npm run typecheck` as sanity.
- TDD on T3, T5, T9, T10, T11, T12 — test first, watch fail, implement, watch pass.
- No scope creep. Log surprises to `clean-room/parity/NOTES.md`.
- All work stays on slice branch `feat/parity-v0.2-s02-error-taxonomy`.
- NO push / PR / master merge.

## Post-implementation

1. All tests green.
2. Write `clean-room/parity/s02-summary.md` — deviations, decisions, follow-ups.
3. `git checkout feat/coding-agent-parity-v0.2 && git merge --no-ff feat/parity-v0.2-s02-error-taxonomy`.
4. Delete slice branch locally.
