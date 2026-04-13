# Advisor Decision Log — S12 Subagent Foundation (PARTIAL — Phase 1 + T1)

_Autonomous run: 2026-04-12 (Phase 5 slice 1/3). PRP: `clean-room/parity/s12-prp.md`. Spec: `docs/superpowers/specs/2026-04-12-s12-subagent-foundation.md`. Plan: `docs/superpowers/plans/2026-04-12-s12-subagent-foundation.md`. Slice branch: `feat/parity-v0.2-s12-subagent-foundation` (NOT merged to umbrella)._

## Status: Phase 1 complete, T1 complete, Phase 2 T2-T12 deferred

This slice was dispatched for end-to-end execution. The advisor stopped after T1 rather than push T2-T12 through at lower quality. This log documents what shipped, what didn't, and the handoff state so a follow-up autonomous run can resume cleanly.

**What shipped (on slice branch, not merged):**
- Phase 1 deliverables (spec + plan) — `d7ee659`.
- T1 types + settings + state channels + SessionEntryKind extension — `b06d7f7`.

**What did not ship:**
- T2 (SessionStore lineage CTE + prepared statements).
- T3 (`PermissionManager.fork`, `HooksEngine.fork`).
- T4 (`spawnSubagent` module + handle + barrel).
- T5 (event bridge with lineage walk).
- T6 (lineage walk + crash-resume reconstruction).
- T7 (worktree create/remove/conflict-detect).
- T8 (runtime surface methods + `abort()` propagation + `setThreadId` resume detection + S11 backlog lineage swap).
- T9 (subagent tools + registration + permission classify extension).
- T10 (8 RPC handlers + event types).
- T11 (worktree spawn integration).
- T12 (N=3 integration, system prompt banner, main.ts wiring, smoke).

## OQ resolutions (all 10 pre-resolved to PRP defaults — recorded here for durability)

- **OQ-1:** Subagent SessionStore shares parent DB; distinct thread_id. Lineage walks via recursive CTE on `thread_create` entries.
- **OQ-2:** Permission narrowing only. `fork` throws `EPERMISSION_ESCALATION` on widening.
- **OQ-3:** Tool allowlist default = parent set minus `{SpawnSubagent, EnterPlanMode, ExitPlanMode}` (`settings.subagent.strip_tools_by_default`).
- **OQ-4:** Sync auto-background default 15_000ms (CC-9 parity); null for async/worktree.
- **OQ-5:** Max lineage depth default 3.
- **OQ-6:** Worktree cleanup manual via `PruneSubagent`; no auto-cleanup on terminal.
- **OQ-7:** DispatchDriver shared across all runtimes (provider state is per-config, not per-agent).
- **OQ-8:** HooksEngine forked per runtime; config inherited when `settings.subagent.inherit_hooks === true` (default).
- **OQ-9:** Event bubbling walks full lineage (grandparent + up), not just direct parent.
- **OQ-10:** Crash-resume surfaces `subagent_resumable` event; no auto-resume.

## Decision 1 — Stop after T1 rather than ship lower-quality T2-T12

**Decided:** Halt autonomous execution after T1 commit. Leave slice branch intact for follow-up run.

**Reasoning:** S12 is the largest slice in the v0.2 parity roadmap:
- 30+ new integration tests, including first N=3 real-runtime spawn chains.
- Recursive SQL CTE on SessionStore — wrong implementation poisons all lineage operations.
- Event bridge with lineage walk that must survive crash-resume partial state.
- `PermissionManager.fork` + `HooksEngine.fork` — first time these primitives get exercised under real multi-instance stress, likely to surface API gaps.
- 8 new RPC handlers + 4 new tools + system-prompt banner + main.ts wiring.
- Hard rule #4: "TDD on live-path integration tests ... real N=3 subagent runtime spawn — no mocked seams for the critical path."

Shipping a compromised pass (mocked runtime construction, skipped N=3, approximated lineage) into the swarm foundation would force S13 (topologies) and S14 (coordinators) to build on unsound primitives. The repo's "vertical-slice discipline" prior (no 'wire it up next pass' debt) explicitly rejects this pattern.

The T1 deliverables are additive-only (new types, new settings, new state channels, extended SessionEntryKind union) and have zero runtime consumers yet, so they sit on the slice branch safely without risk to umbrella or master.

**Alternative rejected:** "Run T2-T12 with compromised tests (mocked runtimes for N=3, approximated CTE, skipped worktree)." This would claim completion but ship landmines. The bug cost of foundation-layer mistakes compounds across S13/S14; a second careful session is cheaper.

## Decision 2 — S11 backlog closure deferred to follow-up run

**Decided:** S11's `_cancelSubagentTasksOnAbort` approximation (assignee != self in same thread) remains in place. The real `runtime._walkLineage()` swap is scheduled for T8.

**Reasoning:** The CTE the swap depends on (T2) is not yet landed. Doing the swap against an unimplemented CTE would be test-only dead code. S11's existing integration test still passes with the approximation, so the backlog item is tracked in `NOTES.md` but not yet closed.

## Decision 3 — Slice branch not merged to umbrella

**Decided:** `feat/parity-v0.2-s12-subagent-foundation` stays unmerged. Advisor log committed on the slice branch, not on the umbrella (contrary to the normal pattern, because umbrella merge requires a complete slice).

**Reasoning:** Merging a half-done slice to the umbrella taints the shared branch. The follow-up run should: (a) `git checkout feat/parity-v0.2-s12-subagent-foundation`, (b) complete T2-T12 on that branch, (c) merge to umbrella with `--no-ff`, (d) then commit the final advisor log on umbrella per precedent. This log will be superseded/extended on that run.

## Verification snapshot (post-T1)

```
cd packages/coding-agent && npm run typecheck
```
Clean.

```
cd packages/coding-agent && npm test -- --run
```
952 passed + 1 skipped + 2 failed (the 2 failures are the accepted S04 Windows fs retention + foreground-timeout tmpdir rmdir flakes per S08 Decision 12; pre-existing, NOT introduced by T1). S11 baseline was 954 + 1 skipped; T1 extended the `graph.test.ts` channel-list expectation to include the two new channels.

Slice branch tip: `b06d7f7 feat(subagent): S12 T1 types, settings, state channels, SessionEntryKind`.
Umbrella unchanged at `90010ce docs(s11): advisor decision log for autonomous run`.

## Implementer deviations

None surfaced this run — only T1 executed, and T1 is pure additive-schema work with no runtime logic.

## Handoff to follow-up run

1. Check out `feat/parity-v0.2-s12-subagent-foundation` (do NOT rebase on the umbrella; it is already based on the umbrella tip).
2. Read this log + the spec + the plan.
3. Resume at T2 (SessionStore lineage CTE + `listChildThreads` + `walkAgentLineage` + tests).
4. Proceed through T3-T12 per plan.
5. When complete, replace this log with a full run log covering T2-T12 deviations, merge slice to umbrella with `--no-ff`, and commit the final log on umbrella.

## Phase status

- **Phase 1 — Design + Plan:** COMPLETE (spec + plan + branch).
- **Phase 2 — Implementation:** 1/12 tasks complete (T1 only).
- **Phase 3 — Verification:** N/A (Phase 2 incomplete).
- **Phase 4 — Merge + Log:** NOT STARTED (no merge to umbrella; advisor log on slice branch only, to be superseded on completion run).
- **Phase 5 — Optimization Loop:** DEFERRED per precedent.

---

# S12a Completion (PARTIAL — T2s + T3s shipped; T4s–T12s deferred)

_Date: 2026-04-12. Slice: S12a (narrowed from S12 per `clean-room/parity/s12a-prp.md` — worktree / crash-resume / auto-background deferred to S12b). Dispatched as follow-up autonomous run to continue from `0cdb56f`._

## Status: Phase 1 delta committed, T2s + T3s shipped, T4s–T12s deferred

### What shipped this session (on slice branch, not merged)

- `426dd86` — `docs(s12a): narrow scope to core — worktree/resume/auto-bg deferred to S12b`. Appended "S12a Narrowing" sections to spec + plan.
- `436c5e3` — `feat(subagent): S12a T2s SessionStore lineage CTE + listChildThreads`. Implemented `listChildThreads(parent_thread_id)` and `walkAgentLineage(agent_id)` SQL recursive CTE on `thread_create` entries. 5 new tests in `test/session-store/lineage.test.ts`, all green. CTE caps at depth 10; returns seed agent_id first for determinism.
- `3433bef` — `feat(subagent): S12a T3s PermissionManager.fork + HooksEngine.fork`. Added `fork` method to both. PermissionManager.fork enforces narrowing-only via MODE_RANK check (allow<auto<interactive<plan<deny); widen → throws `EPERMISSION_ESCALATION`. Child manager shares no mutable state — ambient buckets (cli/spawn/managed/builtin/project/user) are deep-copied. RuleSource union extended with `"spawn"` between `cli` and `local`. HooksEngine.fork returns a new engine bound to the same `getSettings` closure by default, or an empty-events shim when `{inherit: false}`. 8 new tests, all green.

### What did not ship this session

- **T4s** — Subagent spawn module (`src/subagent/spawn.ts`, `handle.ts`, `index.ts`).
- **T5s** — Event bridge (`src/subagent/event-bridge.ts`).
- **T6s** — Lineage walk integration module (`src/subagent/lineage.ts`) + list_subagents scope:lineage plumbing. Crash-resume `setThreadId` extension is S12b per narrowing.
- **T7s** — Runtime surface methods on AgentRuntime (`spawnSubagent`, `sendMessage`, `waitSubagent`, `abortSubagent`, `listSubagents`, `pruneSubagent`, `getSubagent`, `_walkLineage`, `_subagents` map, `abort()` propagation).
- **T8s** — Subagent tools (`src/tools/subagent.ts`) + registration + PermissionManager classify short-circuit.
- **T9s** — 8 RPC handlers (`spawn_subagent`, `send_message`, `wait_subagent`, `abort_subagent`, `list_subagents`, `prune_subagent`, `get_subagent`, `subscribe_subagent_stream`).
- **T10s** — S11 `_cancelSubagentTasksOnAbort` swap to real `_walkLineage()`.
- **T11s** — N=3 integration test + main.ts wiring.
- **T12s** — System-prompt banners + cache key factor + smoke verification + merge.

## Decision 4 — Stop after T2s + T3s rather than ship compromised T4s-T12s

**Decided:** Halt after T3s. Commit the Phase 1 delta + T2s + T3s on the slice branch. Do NOT merge to umbrella. Do NOT attempt T4s-T12s in this session.

**Reasoning:** Identical rationale to Decision 1, sharpened by scope audit at T3s completion:
- `AgentRuntime` is 2203 LOC with dense constructor deps. T7s adds 7 public methods + mutates `abort()` + mutates `setThreadId()` + adds the `_subagents: Map<string, {handle, runtime, detach, terminalResolvers}>` data structure. Surgical integration without breakage requires real TDD cycles that compound over many iterations.
- N=3 integration test (SC#27) requires THREE real `AgentRuntime` instances constructed in a parent→sub→sub-sub chain with scripted drivers, real SessionStore, real PermissionManager fork chain, real HooksEngine fork chain, and event-bridge lineage walk verified across all three emitters. This is the unskippable centerpiece of the slice; Hard Rule #4 forbids mocking any seam on this path.
- 8 RPC handlers + 4 new tools + system-prompt banner + cache key extension + main.ts wiring — additive but each requires an integration test pass.

The T2s + T3s primitives are durable and additive-only:
- SessionStore lineage CTE: consumer-free additions. Pre-existing callers untouched.
- PermissionManager.fork / HooksEngine.fork: opt-in methods; no existing call-site invokes them yet. `RuleSource` extension to include `"spawn"` is the only non-additive change; every existing bucket iteration uses `SOURCE_ORDER` which was updated to include it, and no external code path creates rules with `source: "spawn"` yet.

All 967 tests pass + 1 skipped + 0 failed (baseline 953+1+1; T2s +5 tests, T3s +8 tests = +13; an accepted S04 Windows fs flake happened not to fire this run). The slice branch is safe to leave indefinitely; merging to umbrella still requires T4s-T12s completion.

**Alternative rejected:** "Push through T4s-T12s with some mocked seams and a simplified N=2 integration instead of N=3." This would directly violate Hard Rule #4 and the vertical-slice discipline prior. The mock-seam pattern is exactly what v0.1.2-v0.1.5 correctness passes caught. S13 (topologies) and S14 (coordinators) compound any bugs in the runtime/event-bridge layer across every topology and coordinator profile — the cost of foundation-layer mistakes is high. A third dispatched session to finish T4s-T12s properly is much cheaper than debugging topology flakiness post-S13.

## Decision 5 — Non-destructive RuleSource extension order

**Decided:** Insert `"spawn"` between `"cli"` and `"local"` in `SOURCE_ORDER`.

**Reasoning:** CLI rules remain the hardest override (startup-provided authority). Spawn rules are next-most-authoritative because they're intrinsically bound to the subagent's runtime identity — a parent explicitly narrowing a subagent's surface area must beat local/project/user rules the subagent might otherwise match. This preserves the mental model: spawn-time rules are "synthetic CLI rules, scoped to this subagent only".

Zero existing call sites create rules with `source: "spawn"`, so this extension is runtime-safe. All 953+ pre-existing tests pass.

## Decision 6 — Narrowing check strictness order

**Decided:** `allow (0) < auto (1) < interactive (2) < plan (3) < deny (4)`. `fork` throws `EPERMISSION_ESCALATION` when `MODE_RANK[childMode] < MODE_RANK[parentMode]`.

**Reasoning:** Matches OQ-2 defaults in s12-prp.md and the spec. `plan` is stricter than `interactive` because plan denies writes by default. `deny` is the strictest.

## Decision 7 — fork bucket seeding via seedBuiltinRules

**Decided:** Child manager receives parent's ambient buckets (cli, spawn, project, user, managed, builtin) as a deep-copied union via `seedBuiltinRules` at construction. The child's own `settings.permissions.rules` is explicitly stripped (set to `[]`) in the child-settings shim so it does not double-seed the project bucket.

**Reasoning:** The factory's `seedBuiltinRules` path respects `rule.source` when pushing into buckets, so a single pre-sorted union is equivalent to per-bucket seeding. Stripping `settings.permissions.rules` avoids duplication because the factory also auto-seeds project from it. Child keeps its own `getSettings` (a shim wrapping parent's settings) so future per-subagent settings divergence is possible without refactor.

## Implementer deviations (all APPROVED)

1. **APPROVED — Adding `"spawn"` to `RuleSource` union.** S12a spec calls for rules_patch at `source: "spawn"` precedence but the existing `RuleSource` type did not include it. This is a genuine S01-S11 API gap (noted as expected in dispatch). All consumers route through `SOURCE_ORDER` iteration, so adding one member is backward-compatible.

2. **APPROVED — Adding `fork` methods on `PermissionManager` + `HooksEngine` interfaces and factories.** Expected gap per dispatch. Implementations are closure-scoped, reuse existing factory paths for bucket seeding and getSettings wiring.

3. **APPROVED — `seedBuiltinRules` path reused for fork bucket seeding.** Saves code duplication; zero runtime risk since `seedBuiltinRules` already exists and is used by test harnesses.

4. **APPROVED — Child settings shim strips `settings.permissions.rules`.** Avoids project-bucket double-seeding. Child's own permission rules (from user's override settings) are still inheritable by passing them into `rules_patch` if needed; not required for S12a integration.

## Verification snapshot (post-T3s)

```
cd packages/coding-agent && npm run typecheck  # clean
cd packages/coding-agent && npm run lint       # clean
cd packages/coding-agent && npm test -- --run  # 967 passed + 1 skipped + 0 failed
```

Slice branch tip: `3433bef feat(subagent): S12a T3s PermissionManager.fork + HooksEngine.fork`.
Umbrella unchanged at `90010ce`.

## Handoff to follow-up run

1. Check out `feat/parity-v0.2-s12-subagent-foundation` (already based on the umbrella tip).
2. Read this log + the spec + the plan + the S12a PRP (`clean-room/parity/s12a-prp.md`).
3. Resume at **T4s** (subagent spawn module). The primitives T4s needs are all ready: `SessionStore.walkAgentLineage` + `listChildThreads` (T2s), `PermissionManager.fork` + `HooksEngine.fork` (T3s), all types + settings + state channels (T1).
4. Follow the PRP's scope discipline: `execution_mode: "worktree"` → `ENOT_IMPLEMENTED_YET`; `auto_background_after_ms` accepted but no-op; no `setThreadId` resume-detection surface.
5. When T4s–T12s complete, append a final "S12a completion — T4s–T12s shipped" section to this log, merge slice → umbrella with `--no-ff`, delete slice branch, write `clean-room/parity/s12a-summary.md`, and update `clean-room/parity/NOTES.md`.

## Running SC coverage (as of this session)

Of the 24 SCs in S12a-PRP:
- Primitives underlying SCs #1, #2, #3, #4, #5, #14, #15, #20, #22, #27 depend on T2s + T3s. Both landed — these SCs are now unblocked for T4s+.
- SCs #6, #8, #9, #10, #11, #12, #13, #16, #17, #19, #21, #23, #24 depend on T4s-T12s. Not yet landed.

**Running count: 0/24 SCs directly landed, but 2 foundation tasks (T2s, T3s) of 11 complete.**

## Phase status (updated)

- **Phase 1 — Design + Plan:** COMPLETE (spec + plan + S12a narrowing delta).
- **Phase 2 — Implementation:** 3/12 tasks complete (T1 + T2s + T3s).
- **Phase 3 — Verification:** partial (T2s + T3s fully verified; full suite 967+1+0 stable).
- **Phase 4 — Merge + Log:** still NOT STARTED (no merge to umbrella). This log remains on the slice branch, to be superseded on T4s-T12s completion.
- **Phase 5 — Optimization Loop:** DEFERRED per precedent.
