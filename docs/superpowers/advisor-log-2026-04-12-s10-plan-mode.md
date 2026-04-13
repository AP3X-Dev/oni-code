# Advisor Decision Log — S10 Plan Mode

_Autonomous run: 2026-04-12 (Phase 4 slice 1/2). PRP: `clean-room/parity/s10-prp.md`._

## Decision 1 — Plan file at `.oni/plan.md`, configurable (OQ-1)

**Decided:** Default `.oni/plan.md`; `settings.plan_mode.plan_file_path` overridable.
**Reasoning:** Consistent with `.oni/` convention (already used for skills project source in S07). Single well-known location simplifies UI integration.

## Decision 2 — Single-file per workspace (OQ-2)

**Decided:** One plan file per cwd; multi-plan concurrent sessions not supported in S10.
**Reasoning:** Keeps surface minimal. Multi-agent plan drafting over same workspace is edge case; future slice can partition by agent_id if observed.

## Decision 3 — External plan file edits allowed (OQ-3)

**Decided:** Plan file is a live document; external edits picked up on next read.
**Reasoning:** Users may want to paste plan templates or edit in their editor while the agent drafts. Treating it as agent-owned would be hostile.

## Decision 4 — File-level rollback only (OQ-4)

**Decided:** Rollback reverts file mutations via S02 ledger. Bash side-effects (network, process spawns, non-file state) not reverted.
**Reasoning:** Consistent with existing S02 guarantees. Claiming full rollback when only files are covered would mislead users. Documented limitation in tool-result text.

## Decision 5 — Plan mode doesn't touch queues (OQ-5)

**Decided:** No interaction with steering/follow-up queues on entry or exit.
**Reasoning:** Orthogonal concerns. S09 handles queue durability; plan mode is an execution-phase toggle.

## Decision 6 — Skills respect current permission mode (OQ-6)

**Decided:** No bypass. A skill attempting write during plan mode hits same denial.
**Reasoning:** Permission evaluation is per-call, skill-invocation-agnostic. Bypassing would create a covert-write channel.

## Decision 7 — Anchor checkpoint by default (OQ-7)

**Decided:** `auto_checkpoint_on_exit: true` default.
**Reasoning:** Rollback is S10's primary value proposition. Anchor-less exits lose it; users would hit surprise-no-rollback cases.

## Decision 8 — Exit without active returns EPLAN_NOT_ACTIVE (OQ-8)

**Decided:** Recoverable error; no mode change.
**Reasoning:** Prevents accidental mode toggles. Symmetric with EPLAN_ALREADY_ACTIVE on double-enter.

## Decision 9 — Phase 2 execution (SELECTION)

**Decided:** Subagent-driven; single implementer.
**Reasoning:** S01-S09 precedent. S10 scope (~2900 LOC + 32 tests) fits one implementer.

## Decision 10 — Phase 3 implementer deviations (consolidated CLARIFICATION)

**Decided:** APPROVED all 5 deviations.
**Reasoning:**
1. **EnterPlanMode/ExitPlanMode short-circuit in PermissionManager.evaluate** (hard-coded name check allowing regardless of rules) — Defensive pragmatism. Without this, a user-installed deny-rule pattern matching the tool name could brick plan mode toggles. Alternative tool-metadata flag (`read_side: true`) would require broader ToolSpec schema changes; name-check is bounded scope. Add `read_side` flag to ToolSpec as a future generic mechanism.
2. **Default `writable_paths` contains both `.oni/plan.md` and `**/.oni/plan.md`** — Defensive coverage for relative vs absolute path args. Edit tool may pass either shape depending on caller. Future path-normalization pass can collapse. Harmless overlap.
3. **Rollback walks both `content:[tool_use]` blocks AND `tool_calls[]` assistant field** — Necessary robustness. `llm-call.ts` persists tool calls in `tool_calls[]`; some driver shapes use `content:[tool_use]`. Spec algorithm assumed one shape; supporting both prevents silent no-op rollback.
4. **`rollbackPlan` bypasses `ledger.replay` and reverts per-path** (bounded 0..100 turn-index probe) — S02's `ledger.replay(turn_index)` is turn-scoped; plans span multiple turns. Per-path reversal walks the ledger once per affected path. Backlog note calls out `ledger.entriesForAgent` as a natural future helper. Not scope creep; genuine API gap surfaced by S10 work.
5. **Integration tests SC#4/SC#8 set `settings.edit.freshness_mode = "off"`** — Test-only accommodation. Tests don't script prior `read_file` to establish freshness; production default stays strict. No production behavior change.

None add scope beyond PRP.

## Decision 11 — S04 retention flake recurrence (ESCALATION — already accepted)

**Question:** Pre-existing S04 flakes (retention + foreground-timeout) continue rotating under full-suite parallel load in S10 verification.
**Decided:** Accept per S08 Decision 12.
**Reasoning:** Unchanged; S04 hardening slice in backlog.

## Decision 12 — Phase 4 branch completion (SELECTION)

**Decided:** Merge to umbrella with `--no-ff`.
**Reasoning:** PRP explicit; precedent.

## Decision 13 — Phase 5 optimization loop (DESIGN_APPROVAL / deferral)

**Decided:** DEFER.
**Reasoning:**
- S10 shipped 915/916 green (1 S04 flake accepted).
- Forward `[S10-adjacent]` notes point to S11 (task tracking) or S02 ledger enhancements, not S10-internal issues.
- Phase 4 slice 1/2 complete; next is S11.

## Phase 4 progress

**1/2 done**: S10 Plan Mode ✓. Next: **S11 Todo/Task Tracking** — TodoWrite/TaskCreate state machine + session sidebar; matches CC-8. Per PARITY_GAPS.md.

Combined across Phases 1-4 S10: 915 tests (up from 883+1 at Phase 3 end). CC-7 (Plan Mode) now at parity; beat-the-bar via S09-backed rollback.

## Backlog from S10

- **`ledger.entriesForAgent(agent_id)` helper** — S02 extension for multi-turn rollback (currently S10 probes turn-indexes 0..100).
- **`read_side: true` on ToolSpec** — replace name-check short-circuit with a generic flag. Small ToolSpec schema extension.
- **Multi-plan partition by agent_id** (`.oni/plans/<agent_id>.md`) — future if multi-agent workspace contention observed.
- **Plan file versioning/diff** — future UX slice; SessionStore plan_mode_start entries already contain historical plan_ids.
- **bash side-effect rollback** — genuinely out-of-scope; would require command-level reverse semantics.
