# Advisor Decision Log — S09 Checkpoint + Queue Durability

_Autonomous run: 2026-04-12 (Phase 3 slice 2/2 — Phase 3 complete). PRP: `clean-room/parity/s09-prp.md`._

## Decision 1 — Checkpoint every tool result by default (OQ-1)

**Decided:** `every_n_tool_results: 1` default; configurable.
**Reasoning:** Maximum safety default; SQLite append is sub-millisecond so no latency cost. Users with very fast tool chains can bump to 2-3.

## Decision 2 — Curated state_hash subset (OQ-2)

**Decided:** `{messages_length, turn_count, compact_escalation_level, skill_depth, halt_reason, aborted}`.
**Reasoning:** Deterministic + stable. Full state would change every assistant token (ephemeral) and make hashes meaningless. This subset captures turn progress + S08 escalation + S07 skill depth + halt state.

## Decision 3 — Retry tool goes through permission/hook gates fresh (OQ-3)

**Decided:** `resume({strategy: "retry_tool"})` treats the re-invocation as a new call — S05 permissions evaluated, S06 PreToolUse hook fires, PostToolUse fires after.
**Reasoning:** User may have changed permission rules between crash and resume; safer to re-evaluate. Matches "resume is just a new invocation from the runtime's perspective" framing.

## Decision 4 — Abandon uses plain-English ABANDONED: prefix (OQ-4)

**Decided:** Synthetic tool_result content = `"ABANDONED: turn interrupted by previous session crash; tool was not re-executed"`.
**Reasoning:** Models pattern-match on plain English + `is_error: true`; structured format would add parsing burden for recoverable-class handling. Matches existing S02 error-content conventions.

## Decision 5 — Multi-orphan halts with explicit error (OQ-5)

**Decided:** More than one orphaned tool_call in a single turn → halt with `EINTERRUPTED_MULTI_ORPHAN` marker; auto-handling not attempted.
**Reasoning:** Exotic case (happens only if crash during parallel tool dispatch). Auto-handling could retry tools in wrong order or skip dependent state. Safer to require explicit SessionStore triage.

## Decision 6 — Detection flag-gated, default on (OQ-6)

**Decided:** `settings.checkpoint.detection_on_startup: true` default.
**Reasoning:** Useful for production; can be disabled in ephemeral CI tests that spin up fresh SessionStores per case. Default to safety.

## Decision 7 — Synchronous SessionStore writes for queue durability (OQ-7)

**Decided:** `steer()` / `followUpMsg()` write SessionEntry before returning; caller sees the event AFTER disk persistence.
**Reasoning:** better-sqlite3 is synchronous and sub-millisecond; async persistence would introduce ack-before-durability ambiguity. Durability before acknowledgement is the correct invariant.

## Decision 8 — Compaction preserves checkpoints (OQ-8)

**Decided:** Compaction does NOT invalidate checkpoints. Checkpoint references `turn_index` and `last_tool_call_id`; compaction changes message contents but preserves tool_use_ids and turn_count.
**Reasoning:** Resume across a compaction boundary works because the `tool_call` SessionEntry remains in the store (compaction modifies in-state messages, not the immutable SessionStore audit trail). Verified by S08 integration tests that don't touch turn_index.

## Decision 9 — No auto-resume on startup

**Decided:** Runtime construction emits `thread_resumable` event and sets `runtime.resumable = true` — but never auto-calls resume.
**Reasoning:** Retry_tool can have side effects (e.g., re-invoking a partially-landed write_file). User/UI must choose strategy explicitly.

## Decision 10 — Phase 2 execution (SELECTION)

**Decided:** Subagent-driven; single implementer.
**Reasoning:** S01-S08 precedent. S09 scope (~3100 LOC + 35 tests) fits one long-running implementer.

## Decision 11 — Phase 3 implementer deviations (consolidated CLARIFICATION)

**Decided:** APPROVED all 3 deviations.
**Reasoning:**
1. **SessionStore.entries() ordering changed to `ORDER BY rowid ASC`** (was `created_at ASC, id ASC`). Implementer discovered latent non-determinism on same-millisecond inserts — the prior scheme depended on id lexicographic order to break ties but id generation isn't lock-step with rowid insertion. rowid is SQLite's monotonic insertion counter and gives the correct append-only semantics. All prior session-store tests still green. This is a bug fix uncovered by S09 work, not scope creep — the new interrupted-turn detection would have flaked intermittently under the old ordering.
2. **`resume({retry_tool})` re-invokes via `toolHost.getHandler(name)` with standalone S05/S06 gate calls** rather than routing through the full tool-executor node. Preserves the fresh-gate guarantee from OQ-3 (permission + hook evaluated) but skips S02 retry/classification loops. Trade-off: retry is "one shot through gates, not a whole new turn iteration." Spec was ambiguous on this; implementer's choice is defensible and keeps resume side-effects bounded. If a retry itself fails in a way S02 retry would have recovered, the operator can call resume again with abandon_tool.
3. **`getToolCallByUseId` retained as a helper** even though `runtime.resume` uses the report's embedded args directly. Harmless; future UIs/forensic tooling can use it. Spec'd originally so this isn't scope creep — it's keeping a spec'd surface available.

None add scope beyond PRP. Deviation #1 is particularly valuable: fixing an entropic bug surfaced by new test coverage is the exact payoff of integration-test-first discipline.

## Decision 12 — S04 retention flake recurrence (ESCALATION — already accepted)

**Question:** S04 retention test flaked once under full-suite parallel pool during S09 verification.
**Decided:** Accept per S08 Decision 12 (extended from S07 Decision 11).
**Reasoning:** Same pre-existing flake class (Windows fs timing under parallel workers). Passes clean in isolation. Backlog slot for an S04 hardening slice remains; not S09 territory.

## Decision 13 — Phase 4 branch completion (SELECTION)

**Decided:** Merge to umbrella with `--no-ff`.
**Reasoning:** PRP explicit; precedent across S01-S08.

## Decision 14 — Phase 5 optimization loop (DESIGN_APPROVAL / deferral)

**Decided:** DEFER.
**Reasoning:**
- S09 shipped 883/884 green (1 S04 flake accepted per Decision 12).
- Forward notes all point to S12+/S04-hardening, not S09-internal issues.
- **Phase 3 complete.** Next: Phase 4 (Core Tools) — S10 Plan Mode, S11 Todo/Task tracking.

## Phase 3 Complete

With S09 merged, **Phase 3 (Long-Task Reliability) is fully done**:

```
✓ S08  compaction reliability
✓ S09  checkpoint + queue durability
```

**Combined across Phases 1-3:** 883 tests (up from 806 at Phase 2 end); iterative-fold compaction + 3-level escalation + file restoration + per-role briefs + persisted queues + intra-turn checkpoints + crash-resume all swarm-aware from day one.

**Long-task reliability win:** a 100-turn oni-code session now survives a crash, SIGTERM, or dropped RPC client without losing steering/follow-up or silently skipping a tool mid-turn. Pi has in-memory queues (lost on crash) and no intra-turn checkpoints; Claude Code has neither. Beat both.

**Next: Phase 4 (Core Tools)** — S10 Plan Mode (two-phase plan→execute, write-restricted plan drafting), S11 Todo/Task Tracking (TodoWrite/TaskCreate state machine, session sidebar).

## Backlog from S09

- **S04 Windows fs flake triage** — unchanged from S08 backlog; S04 hardening slice candidate.
- **`state_hash` divergence resolution** — S09 records hashes but doesn't act on mismatches. Future slice can surface divergence warnings on resume.
- **Queue TTL / pruning** — long-lived threads accumulate queue_enqueue/drain entries. S19+ maintenance slice.
- **Multi-orphan auto-recovery** — current behavior halts; if users hit this in practice, a UI-driven reconciliation flow is a future slice.
- **Resume "retry_tool" with S02 retry loop** — current retry is single-shot through gates. If transient errors surface, future slice can wrap retry in the tool-executor retry loop.
