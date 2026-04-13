# Advisor Decision Log — S11 Todo/Task Tracking

_Autonomous run: 2026-04-12 (Phase 4 slice 2/2). PRP: `clean-room/parity/s11-prp.md`. Spec: `docs/superpowers/specs/2026-04-12-s11-todo-tasks.md`. Plan: `docs/superpowers/plans/2026-04-12-s11-todo-tasks.md`._

## Decision 1 — Separate `task_create` / `task_update` SessionEntry kinds (OQ-1)

**Decided:** Two entry kinds. `task_create` payload holds the full `TaskRecord` snapshot; `task_update` payload holds `{task_id, diff, prev_status, next_status}`.
**Reasoning:** Replay cost stays linear in mutation count. Single-kind with `op` discriminator was the runner-up; two kinds gives free append-log filtering (S04 harness pattern) and clearer audit trails. Parity with `plan_mode_start` / `plan_mode_end` split from S10.

## Decision 2 — Per-thread active-task cap of 200 (OQ-2)

**Decided:** `settings.tasks.max_active_tasks: 200`. 201st `TaskCreate` returns `ETASK_CAP` error, no SessionEntry, no state mutation.
**Reasoning:** High enough to never hit in practice (Claude Code sessions median under ~20 todos); low enough to catch runaway bridge loops. Raising is a settings bump; lowering is cosmetic.

## Decision 3 — TaskCreated hook vetoable; others observational (OQ-3)

**Decided:** `TaskCreated` runs pre-write and blocks on exit 2 / `{block: true}` response → `ETASK_HOOK_BLOCKED`, no SessionEntry. `TaskUpdated` / `TaskCompleted` / `TaskFailed` / `TaskCancelled` fire observationally (veto result ignored).
**Reasoning:** Symmetric with S05's PreToolUse (vetoable) vs PostToolUse (observational) split. A user who wants to veto completions can wrap the work in a custom `PreToolUse` for the relevant write tool instead.

## Decision 4 — Default scope = "mine" (OQ-4)

**Decided:** `taskList({})` default filters by caller agent_id. Explicit `scope: "all"` lifts the filter.
**Reasoning:** Swarm-safety baseline. When subagents become prevalent (S12+), unscoped lists would leak siblings' work into a subagent's prompt surface. Opt-in breadth is safer than opt-in narrowing.

## Decision 5 — depends_on informational only (OQ-5)

**Decided:** `depends_on` stored on the `TaskRecord`; derived `blocked_by_incomplete_deps` surfaced on `taskList` output; transitions NOT gated on dependency state.
**Reasoning:** Keeps S11 behaviour clean — the tracker is a ledger, not an orchestrator. Enforced semantics belong to a future execution scheduler (S12+ subagent coordinator). Missing dependencies fire `task_dep_missing` events so callers can notice accidental typos.

## Decision 6 — Reconstruction on `setThreadId` replaces Map wholesale (OQ-6)

**Decided:** `_activeTasks` is wiped and rebuilt from SessionStore entries on every `setThreadId`. No merge, no in-flight preservation.
**Reasoning:** Thread-switch = session isolation invariant. Partial merge would leak state across threads. SessionStore is the source of truth; any in-memory divergence from it is a bug.

## Decision 7 — Plan bridge opt-in (OQ-7)

**Decided:** `settings.tasks.auto_complete_on_plan_execute` defaults `false`. When `true` and ExitPlanMode approved, parse `## Steps` from the plan file and create one task per step.
**Reasoning:** Parsing markdown is lossy; users who've written plans outside the rigid Steps convention shouldn't get surprise ghost tasks. Opt-in is a conservative default.

## Decision 8 — Cap check vs. cancel-on-abort default (OQ-8)

**Decided:** `cancel_subagent_tasks_on_parent_abort` defaults `true`.
**Reasoning:** Aligns with user mental model — aborting the parent conversation should not leave orphaned "in_progress" todos. Subagent tasks that the parent didn't own (assignee == self) are left untouched. Opt-out exists for swarm workloads that intentionally decouple.

## Decision 9 — Phase 2 execution (SELECTION)

**Decided:** Subagent-driven; single implementer.
**Reasoning:** S01-S10 precedent. S11 scope (~3100 LOC runtime + tests + integration) fits one implementer. Coordinator sign-off after each task.

## Decision 10 — Phase 3 implementer deviations (consolidated CLARIFICATION)

**Decided:** APPROVED all 3 deviations.
**Reasoning:**
1. **Task tool short-circuit in `PermissionManager.evaluateRaw`** — Same pattern as S10's EnterPlanMode/ExitPlanMode. Hard-coded five names. Future `read_side: true` ToolSpec flag (already in S10 backlog) subsumes both lists. Not scope creep; the alternative would require extending the ToolSpec schema in S11, violating the PRP boundary.
2. **`TaskCancelled` / `TaskFailed` hook payload gains `reason`** when `metadata_patch.cancel_reason` is set on the update. Spec §hook-events listed `reason` as a standard extras field; the runtime threads it through. Test SC#9 asserts it. No production behaviour change vs the design.
3. **SC#19 / SC#20 write plan-file frontmatter directly in tests** instead of going through `enterPlanMode`'s auto-seed then append. The bridge parser is the focus; narrower fixtures keep the test intent clear. Test-only accommodation.

None add scope beyond PRP.

## Decision 11 — Lineage approximation for abort cancellation (CLARIFICATION)

**Question:** `_cancelSubagentTasksOnAbort` walks tasks with `status === "in_progress" && assignee_agent_id !== self && thread_id === self.thread`. True lineage (child agents only) requires a `parent_agent_id` walk not yet materialized in the runtime graph.
**Decided:** Ship the approximation; log a backlog note for S12 to refine once proper lineage lands.
**Reasoning:** Current approximation errs on the safe side (cancels in-progress non-self tasks the parent is aborting). The alternative — doing nothing until S12 — leaves abort semantics ambiguous for the 0.1.6 release. Captured in NOTES.md as `[S11-adjacent] Lineage-aware subagent-task cancellation`.

## Decision 12 — S04 retention flake recurrence (ESCALATION — already accepted)

**Question:** Pre-existing S04 flakes.
**Decided:** Accept per S08 Decision 12.
**Reasoning:** Unchanged; S04 hardening slice in backlog. Full S11 verification run did NOT trip either flake (954 green + 1 skipped, zero failures), consistent with S09's observation that they rotate under load.

## Decision 13 — Phase 4 branch completion (SELECTION)

**Decided:** Merge to umbrella with `--no-ff`.
**Reasoning:** PRP explicit; precedent.

## Decision 14 — Phase 5 optimization loop (DESIGN_APPROVAL / deferral)

**Decided:** DEFER.
**Reasoning:**
- S11 shipped 954/955 green (1 skipped; zero failures, zero flakes this run).
- Forward `[S11-adjacent]` notes point to S12 (subagent foundation), not S11-internal issues.
- Phase 4 slice 2/2 complete; Phase 4 now 2/2 done.

## Phase 4 progress

**2/2 done**: S10 Plan Mode ✓. S11 Todo/Task Tracking ✓.

Combined across Phases 1-4: 954 tests (up from 915+1 at S10 end). CC-8 (Task Tracking) now at parity; beat-the-bar via:
- Integrated plan-bridge (opt-in, no separate TodoWrite-from-plan step).
- Swarm-native scoping baked in from day one (default = mine; explicit = all).
- Lifecycle hooks matching S06 veto semantics (TaskCreated block-before-write).

Next phase: **Phase 5 — Subagent Foundation (S12)**. Per PARITY_GAPS.md §Phase 5: spawn isolated runtime-per-subagent with lineage (`parent_agent_id`), shared SessionStore thread or per-subagent thread, coordinator dispatch primitives. S11's approximate lineage walk in `_cancelSubagentTasksOnAbort` collapses into a real walk at that point.

## Backlog from S11

Appended to `clean-room/parity/NOTES.md`:

- `[S11-adjacent]` Lineage-aware subagent-task cancellation (S12 refinement).
- `[S11-adjacent]` `read_side: true` ToolSpec flag (carried forward from S10).
- `[S11-adjacent]` Enforced `depends_on` (future execution orchestrator).
- `[S11-adjacent]` Task retention / archival for long-running sessions.
- `[S11-adjacent]` Bulk task operations (`TaskBatch` if patterns emerge).
- `[S11-adjacent]` Plan-bridge dependency inference (order-derived depends_on).
