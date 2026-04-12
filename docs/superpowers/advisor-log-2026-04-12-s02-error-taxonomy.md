# Advisor Decision Log — S02 Tool Error Taxonomy + Auto-Rollback

_Autonomous run: 2026-04-12 (following S01). PRP: `clean-room/parity/s02-prp.md`._

## Decision 1 — Retry authority location (DESIGN_APPROVAL)

**Skill:** brainstorming
**Question:** Retry lives in handlers, or in tool-executor?
**Decided:** tool-executor (single authority).
**Reasoning:** PRP §Patterns to Avoid and §Architecture Preferences both mandate executor-owned retry. Handlers only declare classification via `class` on the result.

## Decision 2 — Ledger storage location (DESIGN_APPROVAL)

**Skill:** brainstorming
**Question:** Ledger on graph state channels or runtime-local?
**Decided:** Runtime-local, not checkpointed.
**Reasoning:** Pre-image bytes can be MB-sized. Checkpointing them would balloon SQLite. Replay only needs current-turn ledger; crash-resume would pick up from SessionStore rollback entries (summaries only) not pre-images.

## Decision 3 — Auto-rollback trigger scope (DESIGN_APPROVAL)

**Skill:** brainstorming
**Question:** What triggers auto-rollback? Any tool-test failure, or only Edit+test?
**Decided:** Edit+test only (explicit toggle + explicit test_command).
**Reasoning:** PRP §Scope. Broader triggers (bash failure, write failure) are deferred. S02 ships one concrete harness with clear mechanics; broader rollback policies need independent design work.

## Decision 4 — Cross-agent rollback (DESIGN_APPROVAL / OQ-4)

**Skill:** brainstorming
**Question:** Does a parent rollback recurse into subagent ledgers?
**Decided:** This-agent-only.
**Reasoning:** Cross-agent rollback coordination requires a swarm-level mutation protocol we haven't designed. S13 (swarm topologies) is the natural home. Current scope has only root agents; invariant tested via N=2 integration.

## Decision 5 — Fail-closed on test-command errors (DESIGN_APPROVAL)

**Skill:** brainstorming
**Question:** Test command timeout / spawn failure — treat as pass or fail?
**Decided:** Fail.
**Reasoning:** Fail-open would silently bless broken verification. PRP explicit. Setting could be added later if a user has a specific flaky-test situation.

## Decision 6 — `turn_end.stop_reason` for unrecoverable (DESIGN_APPROVAL)

**Skill:** brainstorming
**Question:** Reuse S01's `"halted"` value or add new `"unrecoverable_error"`?
**Decided:** Add `"unrecoverable_error"` as a distinct value.
**Reasoning:** Consumers benefit from discriminating between cap/divergence halts (S01) and tool-classification halts (S02). PRP permitted either; implementer chose the more informative split.

## Decision 7 — Phase 2 execution approach (SELECTION)

**Skill:** writing-plans
**Decided:** Subagent-driven, single implementer subagent (same as S01).
**Reasoning:** S02 has more moving parts (~2100 LOC including tests) but remains a bounded slice. Single implementer with comprehensive plan beats 16 separate task dispatches.

## Decision 8 — Phase 3 implementer deviations (consolidated CLARIFICATION)

**Skill:** subagent-driven-development
**Question:** Implementer surfaced 6 deviations; approve?
**Decided:** APPROVED all six.
**Reasoning** (per-item):

1. **Per-runtime default-constructed ledgers in N=2 test** — matches PRP §FR-14 directly; clearer than singleton injection.
2. **Unrecoverable-halt path returns both halt state + `messages:[toolMessage(...)]`** — preserves transcript continuity (model's next retrospective turn sees what was attempted). Same pattern S01 uses for loop_halt audit entries.
3. **`turn_end.stop_reason="unrecoverable_error"`** — matches Decision 6 above.
4. **`test_command` cwd via BashController swap-and-restore** — pragmatic NFR-3 compliance (no new deps). Safe under current synchronous execution; tracked for S04 (Bash hardening) to add `cwd` arg on `exec()`.
5. **Over-cap ledger tested at unit level only** — live MB-pre-image in integration would inflate test duration. Unit coverage sufficient.
6. **`requireGraphHook` loose typing on `onRollbackTurn`** — pre-existing repo pattern; tracked in NOTES.md for later cleanup.

None add scope beyond PRP.

## Decision 9 — Phase 4 branch completion (SELECTION)

**Skill:** finishing-a-development-branch
**Decided:** Merge to umbrella locally (`--no-ff`); no PR, no master.
**Reasoning:** PRP §Branch Strategy explicit. Same policy as S01.

## Decision 10 — Phase 5 optimization-loop launch (DESIGN_APPROVAL / deferral)

**Skill:** building-optimization-loops
**Decided:** DEFER launch, same as S01 precedent.
**Reasoning:**
- S02 shipped fully green (20/20 Success Criteria, 577+1 tests, typecheck/lint clean, smoke PONG).
- All 7 NOTES.md items and the 6 §Risks for S03+ are forward-looking (S03/S04/S05/S09/S12/S13 concerns), not S02 gaps.
- User workflow: active collaboration on subsequent slices in the same session. Background recurring loop conflicts with that.
- S01 precedent established this deferral as a valid advisor decision under the skill's §Advisor Dispatch authority.

**Guardrail check:** Non-approval is within advisor authority for optimizer prompt DESIGN_APPROVAL. Tests are green; deviations logged; no work skipped.

**Future trigger:** If S03+ surfaces S02-specific regressions, spec/plan/PRP artifacts remain durable and a loop can be reinstated.
