# Advisor Decision Log — S03 Edit Tool Hardening

_Autonomous run: 2026-04-12 (following S02). PRP: `clean-room/parity/s03-prp.md`._

## Decision 1 — Freshness reducer shape (DESIGN_APPROVAL / OQ-5)

**Skill:** brainstorming
**Question:** `lastValue` replacing the whole map, or merge-in-place per-key?
**Decided:** Merge-in-place per-key via inline `mergeRecord<T>()` helper.
**Reasoning:** Freshness accumulates across reads over many turns. Per-key last-wins preserves entries for unrelated paths. Essential for the cross-turn "I read file A in turn 3, edit in turn 7" workflow.

## Decision 2 — Two-layer fuzzy opt-in (DESIGN_APPROVAL / OQ-2)

**Decided:** Require both `settings.edit.allow_fuzzy` AND per-call `allow_fuzzy: true`.
**Reasoning:** Belt-and-suspenders. Users who enable global fuzzy still must ask per-call. Prevents accidental silent normalization after a config change.

## Decision 3 — verify failure does not auto-retry (DESIGN_APPROVAL / OQ-3)

**Decided:** Report-only. No silent re-write.
**Reasoning:** Avoids infinite loops and silent corruption. Model/user decides with the hash evidence.

## Decision 4 — Fuzzy writes normalized content (DESIGN_APPROVAL / OQ-7)

**Decided:** Normalized content goes to disk.
**Reasoning:** Alternative (preserve surrounding unnormalized bytes, replace only the matched region) requires a per-character origin map much harder to implement. `edit_fuzzy_applied` event surfaces every normalization so observers can react.

## Decision 5 — Strict as default freshness mode (DESIGN_APPROVAL)

**Decided:** `freshness_mode: "strict"` default.
**Reasoning:** New installs get correctness by default. Users with existing workflows can set `"warn"` during transition. Failure mode in strict is a clear error code the model can handle.

## Decision 6 — Phase 2 execution approach (SELECTION)

**Decided:** Subagent-driven, single long-running implementer.
**Reasoning:** Same pattern as S01/S02. S03 is ~2300 LOC but bounded.

## Decision 7 — Phase 3 T15 resolution (CLARIFICATION)

**Question:** Runtime flag + next-prompt empty map, OR thread-id in freshness key, OR freshness_epoch channel?
**Decided:** Primary path — runtime flag `_resetFreshnessNextTurn` + reducer interprets empty-map input as explicit clear signal (distinct from undefined = no update).
**Reasoning:** Cleanest landing. Implementer reported it worked without needing fallbacks. The reducer's clear-signal semantic is documented.

## Decision 8 — Phase 3 implementer deviations (consolidated CLARIFICATION)

**Question:** Implementer surfaced 5 deviations; approve?
**Decided:** APPROVED all five.
**Reasoning**:
1. **BOM stripping removed** — byte-level hashing is the spec's principle ("hash the bytes, not the decoded text"). Pre-S03's strip-and-restore was inconsistent with the new model. Existing BOM test still passes because the test's oldText lies past the BOM.
2. **CRLF dead-heuristic block removed** — unreachable code; test still passes.
3. **Verify-fail integration case scaled back** — in-lock race requires fs-module patching the spec explicitly forbids. Happy-path fully end-to-end; fs-read-failure catch exercises the event path. Real-world verify-fail emits the full forensic event the first time it fires. Acceptable.
4. **Pre-existing `edit.test.ts` + 5 S02 integration tests opted into `freshness_mode: "off"`** — those tests predate the guard, test different surface. Not a regression; new behavior fully covered by new integration suite.
5. Force-add of `s03-summary.md` outside the gitignore rule — untracked in follow-up commit `b40c01b` to match S01/S02 pattern.

None add scope beyond PRP.

## Decision 9 — Phase 4 branch completion (SELECTION)

**Decided:** Merge to umbrella with `--no-ff`.
**Reasoning:** PRP explicit. Same policy as S01/S02.

## Decision 10 — Phase 5 optimization loop (DESIGN_APPROVAL / deferral)

**Decided:** DEFER.
**Reasoning:**
- S03 shipped fully green (all 18 tasks, 616+1 tests, typecheck/lint clean, smoke PONG).
- Implementer surfaced 6 risks — all forward-looking for S04/S09/S12 (freshness growth in long sessions; over_cap mtime-only guard; Windows path quirks; fuzzy disk-content; verify-fail synthetic seam; fatal errors with fuzzy-on).
- S01/S02 precedent for same deferral stands; user workflow is active collaboration on consecutive slices.

## Deviation from process — tracked summary file

The implementer committed `clean-room/parity/s03-summary.md` as a tracked file, despite the `clean-room/` gitignore rule. S01 and S02 summaries were never committed (live on disk only). Fixed with follow-up `git rm --cached` commit (`b40c01b`) to restore pattern consistency. Advisor decision: fix quietly (no PRP deviation necessary — the summary content is correct; the deviation was procedural).
