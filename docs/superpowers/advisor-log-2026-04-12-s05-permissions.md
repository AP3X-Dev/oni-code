# Advisor Decision Log — S05 Permissions Vertical

_Autonomous run: 2026-04-12 (Phase 2 begins). PRP: `clean-room/parity/s05-prp.md`._

## Decision 1 — Default mode (DESIGN_APPROVAL / OQ-1)

**Decided:** `"interactive"`.
**Reasoning:** New installs get safety by default. CC default is equivalent. Auto mode is too loose for first-use; deny mode is too strict.

## Decision 2 — Single enforcement point (DESIGN_APPROVAL)

**Decided:** Tool-executor is the only place permissions are consulted.
**Reasoning:** PRP §Patterns. Distributed checks are error-prone and harder to audit.

## Decision 3 — Fail-closed timeout (DESIGN_APPROVAL)

**Decided:** Prompt timeout → deny. 60s default.
**Reasoning:** Silence is not consent. Matches PRP §Architecture Preferences.

## Decision 4 — Sensitive is additive (DESIGN_APPROVAL)

**Decided:** Sensitive bump never overrides an explicit `allow` rule.
**Reasoning:** Explicit allow is user's conscious decision; sensitivity is a safety net for unconsidered cases.

## Decision 5 — First-match-wins rule ordering (DESIGN_APPROVAL)

**Decided:** Walk sources in order (CLI → local → project → user → managed → builtin), first match wins.
**Reasoning:** Matches CC; simple composition via ordering; no "highest-severity" meta-layer to surprise users.

## Decision 6 — `subagent_restricted_tools` default empty (OQ-4)

**Decided:** `[]` in S05.
**Reasoning:** Machinery is fully in place; S12 (subagent foundation) will refine restrictions based on real subagent use-cases.

## Decision 7 — Inline glob matcher (OQ-5)

**Decided:** Inline ~25-LOC glob; no new dep.
**Reasoning:** NFR-3 honored. Production-quality enough for the patterns we match.

## Decision 8 — `always_allow` → local scope (OQ-7)

**Decided:** `sticky: true` prompt decisions persist to `.oni/permissions.json` (local scope).
**Reasoning:** Users can promote to user-global manually via `set_permission_rule({scope:"user"})`; local is the safer, tracked-in-repo-or-gitignored default.

## Decision 9 — T10 prompt-suspension strategy (CLARIFICATION)

**Question:** Promise-in-node vs state-channel-interrupt pattern?
**Decided:** Promise-in-node with new `emitDirect` callback.
**Reasoning:**
- Implementer discovered Pregel buffers `writer.emit()` events until the node returns. Naive promise-in-node would deadlock (prompt event never reaches RPC, RPC never sends decide, promise never resolves).
- Fix: `emitDirect` callback wired to runtime event sink bypasses Pregel buffering. All permission events (`permission_prompt`, `permission_denied`, `permission_granted`, `permission_timeout`) use `emitDirect`. `tool_start` / `tool_end` continue via the writer (correct — fire post-permission).
- This is substantially simpler than Option B (`interruptBefore` + state-channel resume), required no new graph structure, and preserves Pregel semantics for normal events.

**Architectural note** — `emitDirect` is a generally useful capability for any "event must reach caller DURING node execution" pattern. Likely consumed by S06 hooks (veto flow), S10 plan mode (pre-execute approval), and S12 subagent spawn notifications. Now part of the node-deps vocabulary.

## Decision 10 — Phase 3 implementer deviations (consolidated CLARIFICATION)

**Decided:** APPROVED all 6.
**Reasoning:**
1. **`emitDirect` dep added** — necessary architectural addition for the prompt roundtrip; see Decision 9.
2. **`policy_blocked` returns a toolMessage (not halt)** — matches PRP §FR-14 exactly.
3. **`tool_start` fires from llm-call before permission check** — it's the model's intent announcement; permission-aware UIs subscribe to `permission_denied` to know when the intent was blocked.
4. **Glob normalizes both pattern and value to forward slashes** — required for Windows.
5. **`addRule`/`deleteRule` only scope:"local"** in S05 — matches CC; non-local buckets are construction-time read-only.
6. **`registerPendingPrompt` dep retained but unused inside `evaluate`** — future-proofing; tool-executor is the transport.

None add scope beyond PRP.

## Decision 11 — Phase 4 branch completion (SELECTION)

**Decided:** Merge to umbrella with `--no-ff`.
**Reasoning:** PRP explicit.

## Decision 12 — Phase 5 optimization loop (DESIGN_APPROVAL / deferral)

**Decided:** DEFER, same as S01-S04 precedent.
**Reasoning:**
- S05 shipped fully green (19/19 tasks, 716+1 tests, typecheck/lint/build clean, smoke PONG).
- Implementer surfaced 7 forward risks — all are S06+/S12 concerns or acknowledged limitations.
- Consistent user workflow: active collaboration on consecutive slices.

## Phase 2 Progress

With S05 merged, Phase 2 (Safety & Policy) is **1/3 done**: Permissions ✓; remaining S06 Hooks, S07 Skills v2.

The `emitDirect` architectural addition is particularly valuable for S06 — hook veto semantics need the same "event surfaces before node returns" property.
