# S04 Implementation Plan

_PRP: `clean-room/parity/s04-prp.md`. Spec: `docs/superpowers/specs/2026-04-12-s04-bash-hardening.md`. Slice branch: `feat/parity-v0.2-s04-bash-hardening`._

## Task Ordering

### T1 — Settings additions

**Files:** `src/types.ts`, `src/defaults.ts`
**Work:** Add 6 new keys under `settings.bash.*` per spec. Keep existing keys untouched.
**Acceptance:** typecheck green.

### T2 — BashController cwd arg

**Files:** `src/tools/bash-controller.ts` (survey actual filename)
**Work:**
- Add optional `cwd?: string` to `exec({...})` signature.
- Inside exec, compute effective cwd = `opts.cwd ?? this.cwd`.
- No behavior change for callers omitting the arg.
**Acceptance:** typecheck green; existing bash tests pass.

### T3 — Unwind S02 cwd swap-restore

**Files:** `src/nodes/tool-executor.ts` (auto-rollback test_command site)
**Work:** Replace swap-restore of `bashController.cwd` with `bashController.exec({cmd: testCommand, cwd: settings.edit.test_cwd ?? runtime.cwd, ...})`.
**Acceptance:** S02 auto-rollback integration tests still pass.

### T4 — bash-safety unit tests (TDD)

**Files:** `test/tools/bash-safety.test.ts` (new)
**Work:** Write 12 tests before code exists per spec §Tests. Cover each detector + mode-matrix + custom-pattern merge + off-with-fatal.

### T5 — bash-safety implementation

**Files:** `src/tools/bash-safety.ts` (new)
**Work:** Implement per spec. Regex-based; no dependencies. `parseBashSafety(cmd, mode, customPatterns, context) → SafetyResult`.
**Acceptance:** T4 tests pass.

### T6 — background-bash-registry unit tests (TDD)

**Files:** `test/tools/background-bash-registry.test.ts` (new)
**Work:** 8 tests before code: register, get, list (filters), kill (SIGTERM escalation via fake timers), killByAgent scope, rolling-buffer spillover, retention expiry, shutdown cleanup. Use scripted children via `node -e` or a tiny mock.

### T7 — background-bash-registry implementation

**Files:** `src/tools/background-bash-registry.ts` (new)
**Work:** Closure factory `createBackgroundBashRegistry(opts)`. Map keyed by `task_id`. Listeners attach on register; rolling buffer with spillover writing to temp file; retention-expiry timer on finish. Kill escalation with `killGraceMs`. `killByAgent` filters by `agent_id` then kills each.
**Acceptance:** T6 tests pass.

### T8 — Runtime owns registry + abort hook

**Files:** `src/runtime.ts`
**Work:**
- Construct `BackgroundBashRegistry` in constructor (or inject).
- Expose `runtime.bashRegistry`.
- Extend `abort()`: `await this.bashRegistry.killByAgent(this.agentId)` AFTER signal firing.
- `setThreadId()` does NOT call killByAgent (explicit non-change).
- Runtime teardown (destroy path, if exists — else add): `await this.bashRegistry.shutdown()`.
- `process.on("beforeExit")` best-effort shutdown.
**Acceptance:** typecheck green; existing runtime tests pass; abort-bash test still works.

### T9 — bash tool safety parse + background dispatch (TDD)

**Files:** `test/integration/slice-04-bash-hardening.test.ts` (new, ~6 cases), then `src/tools/bash.ts`
**Work:** Tests first for: safety-deny, safety-warn-proceed, safety-off-allows-non-fatal, fatal-always-denies, background-start-returns-task-id, foreground-streaming-events.

Implement:
- Handler invokes `parseBashSafety` first.
- On deny: return EUNSAFE_CMD + class:"recoverable".
- On warn: emit `bash_safety_warning`, proceed.
- If `run_in_background`: spawn via controller (no exec wait), register in `runtime.bashRegistry`, emit `bash_task_started`, return immediately with `background_task_id`.
- If foreground: call `exec({..., onChunk: emitBashOutputChunk})`; return result with truncation info.
**Acceptance:** 6 integration cases pass.

### T10 — RPC commands (TDD)

**Files:** extend integration test (3 cases), then `src/modes/rpc.ts`
**Work:** Tests: `bash_task_list`, `bash_task_get`, `bash_task_kill`.

Implement:
- Command handlers delegate to `runtime.bashRegistry`.
- Sanitize `rolling_output: Buffer` → `rolling_output_size: number` before returning via RPC.
**Acceptance:** 3 cases pass.

### T11 — Timeout + kill escalation (TDD)

**Files:** extend integration test (2 cases)
**Work:** Tests: foreground timeout SIGTERMs then SIGKILLs after `kill_grace_ms`; background kill via `bash_task_kill` follows same escalation.

Implement (mostly glue to existing BashController.killProcessTree + registry.kill):
- Ensure timeout path in BashController.exec uses kill_grace_ms from settings (parameter already passed via exec opts).
- Registry.kill: SIGTERM → sleep(killGraceMs) → if still running, SIGKILL.
**Acceptance:** 2 cases pass.

### T12 — Output spillover (TDD)

**Files:** extend integration test (1 case)
**Work:** Test: bash command emitting 1 MiB stdout → foreground result has `truncated: true, temp_file_path: "<path>"`; fs.readFile(temp_file_path) returns full output.

Implement: BashController (or onChunk handler) writes ALL bytes to temp file; in-memory buffer is just the tail cap.
**Acceptance:** 1 case passes.

### T13 — N=2 isolation (TDD)

**Files:** extend integration test (1 case)
**Work:** Test: two runtimes with distinct agent_ids; each spawns a background task; runtime A aborts → only A's task killed; B's task still running (assertion: `bashRegistry.get(bTaskId).state === "running"`).

Implement: verify `killByAgent` scope is correct.
**Acceptance:** 1 case passes.

### T14 — Process-tree kill cross-platform audit

**Work:** On Windows: verify `taskkill /T /F /PID <pid>` propagates. On Unix: verify `setsid` + `kill -SIGNAL -<pgid>`. If either broken, patch.
**Acceptance:** Existing `abort-bash.test.ts` + new integration tests green on both platforms (Windows first since it's primary dev target per prior lessons).

### T15 — Retention expiry + cleanup (TDD)

**Files:** extend integration test (1 case) using fake timers
**Work:** Test: task finishes → wait `finished_task_retention_sec + 1s` (fake) → `bash_task_get` returns null AND temp file unlinked.

Implement: registry.register schedules retention timer on finish.
**Acceptance:** 1 case passes.

### T16 — main.ts wiring audit

**Files:** `src/main.ts`
**Work:** Ensure runtime constructor path creates/passes the BackgroundBashRegistry with settings-driven options. Both print and RPC modes. No global singletons.
**Acceptance:** typecheck green; existing main smoke works.

### T17 — Full verification + smoke

**Work:**
```
npm run typecheck
npm run lint
npm test
npm run build
node dist/cli.js -p "respond PONG" --model openai/gpt-4o-mini
```
All green. ~651+1 tests (616+1 before + 12 safety + 8 registry + 15 integration).
**Acceptance:** all green.

## Execution notes

- Order strict. Typecheck between tasks.
- TDD on T4, T6, T9, T10, T11, T12, T13, T15.
- No scope creep (`clean-room/parity/NOTES.md` + `[S04-adjacent]` prefix).
- No push / PR / master / force-add of summary file.
- PRP's 7 OQs pre-resolved with defaults. Override only if reference repos dictate; document.

## Post-implementation

1. All tests green.
2. Write `clean-room/parity/s04-summary.md` — **do NOT `git add` it; it's gitignored**.
3. `git checkout feat/coding-agent-parity-v0.2 && git merge --no-ff feat/parity-v0.2-s04-bash-hardening`.
4. Delete slice branch.
