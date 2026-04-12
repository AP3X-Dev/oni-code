# Advisor Decision Log — S04 Bash Tool Hardening

_Autonomous run: 2026-04-12 (following S03). PRP: `clean-room/parity/s04-prp.md`._

## Decision 1 — `cwd` arg as the contract (DESIGN_APPROVAL)

**Decided:** Add `cwd?: string` to `BashController.exec`; unwind S02's swap-restore in tool-executor's auto-rollback path.
**Reasoning:** S02 forward-note flagged swap-restore as safe-only-synchronously. `cwd` arg is the right architectural contract; multi-agent-safe by construction.

## Decision 2 — Fatal detectors override modes (DESIGN_APPROVAL)

**Decided:** Fork bomb + curl-pipe-shell always deny, regardless of `safety_mode`.
**Reasoning:** These patterns have no legitimate use case in an agent context. If a user really needs the functionality, they can write it to a script file and execute that — the parser is a guardrail, not a prison.

## Decision 3 — Default safety_mode (DESIGN_APPROVAL / OQ-1)

**Decided:** `"warn"`.
**Reasoning:** Friendly default; fatal still blocks. Aggressive users set `"deny"`. Matches spec.

## Decision 4 — Live-tail events for foreground exec (DESIGN_APPROVAL / OQ-6)

**Decided:** Emit `bash_output_chunk` for BOTH foreground and background.
**Reasoning:** Additive; no downside; gives UIs a uniform live-tail mechanism.

## Decision 5 — Registry is runtime-owned, not global (DESIGN_APPROVAL)

**Decided:** Per-runtime registry; N=2 test runtimes have independent registries.
**Reasoning:** Swarm-native invariant. `killByAgent` enforces scope; distinct runtimes can't collide. Matches S01/S02/S03 pattern of runtime-local primitives for high-frequency state.

## Decision 6 — Phase 2 execution approach (SELECTION)

**Decided:** Subagent-driven, single long-running implementer.
**Reasoning:** S04 scope ~2600 LOC + 42 tests. Bounded; single implementer with comprehensive plan.

## Decision 7 — T14 process-tree kill strategy (CLARIFICATION)

**Question:** Windows `taskkill /T /F` reliable for grandchildren? Need `wmic` fallback?
**Decided:** No fallback needed; `taskkill /pid <pid> /T /F` verified to propagate in test harness.
**Reasoning:** Implementer verified with parent→child→grandchild harness; grandchild `process.kill(pid, 0)` returns `ESRCH` after kill. POSIX path unchanged (`process.kill(-pgid, signal)` with `detached: true`).

## Decision 8 — Phase 3 implementer deviations (consolidated CLARIFICATION)

**Decided:** APPROVED all 5 deviations.
**Reasoning**:
1. **`state_delta.last_background_task_id` removed** — state-channel schema doesn't know the key; task_id surfacing via `output` + event is sufficient; cleaner.
2. **Foreground `bash_output_chunk.stream: "combined"`** — `BashController.onUpdate(chunk)` is single-arg at present; refactoring per-stream tagging is out of S04 scope. Background tasks tag correctly. S17 Monitor slice can refactor if needed.
3. **`redactTaskForRpc` returns `rolling_output_tail`** (small preview string) in addition to `rolling_output_size` — additive; gives RPC consumers a taste without subscribing to chunks. No footprint risk.
4. **`runtime.destroy()` added as public method** — explicit awaited shutdown path. Different from `runtime.abort()` (fire-and-forget signal). Clean separation.
5. **`sanitizeShellOutput` re-exported** from `tools/index.ts` — harmless package-surface polish.

None add scope beyond PRP.

## Decision 9 — Phase 4 branch completion (SELECTION)

**Decided:** Merge to umbrella with `--no-ff`.
**Reasoning:** PRP explicit.

## Decision 10 — Phase 5 optimization loop (DESIGN_APPROVAL / deferral)

**Decided:** DEFER.
**Reasoning:**
- S04 shipped fully green (17/17 tasks, 658+1 tests, typecheck/lint/build clean, smoke PONG).
- Implementer surfaced 6 risks — all forward-looking (S05 permissions as the real guardrail; S09 freshness bypass for bash writes; S17 Monitor for per-stream tagging; awaited kill semantics if it matters; temp file eviction cross-platform; beforeExit listener management in tests).
- S01/S02/S03 precedent stands; user workflow is active collaboration on consecutive slices.

## Phase 1 Complete

With S04 merged, **Phase 1 of the roadmap (Loop & Tool Discipline) is fully done**: S01 turn loop + agent role, S02 error taxonomy + rollback, S03 edit hardening, S04 bash hardening. 658+1 tests green; 4 slices landed cleanly; swarm-native invariants held; no regressions against v0.1.x.

Phase 2 (Safety & Policy) opens with S05 Permissions — the slice that will finally emit the `policy_blocked` ToolResultClass that S02 reserved.
