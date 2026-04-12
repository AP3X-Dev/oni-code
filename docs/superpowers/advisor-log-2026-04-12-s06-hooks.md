# Advisor Decision Log — S06 Hooks System

_Autonomous run: 2026-04-12 (Phase 2 slice 2/3). PRP: `clean-room/parity/s06-prp.md`._

## Decision 1 — Subprocess-only in S06 (DESIGN_APPROVAL)

**Decided:** Shell-command hooks only; no in-process JS modules.
**Reasoning:** Simpler isolation model (each hook in its own process). Future slice can add JS hooks if user demand materializes. Subprocess matches CC bar.

## Decision 2 — Sequential dispatch (DESIGN_APPROVAL)

**Decided:** Hooks for a given event run sequentially; first blocker stops remaining.
**Reasoning:** Deterministic veto semantics. Parallel execution would make "which hook blocked?" non-deterministic.

## Decision 3 — Default `"log"` fail_mode (OQ-2)

**Decided:** Hook errors (timeout, non-2 non-0 exit, spawn failure) are logged but don't block by default.
**Reasoning:** User scripts have arbitrary bugs; fail-closed on arbitrary errors would be hostile. Explicit veto via exit 2 remains strict.

## Decision 4 — No hook re-entry (DESIGN_APPROVAL)

**Decided:** `emit` side-effects from hook stdout dispatch via `emitDirect` (RPC surface) only, NOT back into HooksEngine.
**Reasoning:** Infinite-loop guard. Hook-emitted events are observations/notifications, not triggers.

## Decision 5 — Permission authoritative before hooks (DESIGN_APPROVAL)

**Decided:** S05 permissions run FIRST; hooks run only after permission allow.
**Reasoning:** Permissions are centralized policy; hooks are distributed user-scripts. An allow from permissions doesn't bypass a hook's veto (hook can still block), but a deny from permissions short-circuits before any hook runs.

## Decision 6 — 10-min default timeout (OQ-1)

**Decided:** 600000 ms.
**Reasoning:** Matches CC. User scripts sometimes do real work; tight defaults cause flakes.

## Decision 7 — Single-line JSON stdin (OQ-3)

**Decided:** Payload as single-line JSON; hook reads all of stdin then parses.
**Reasoning:** Simplest; universal across shells and languages.

## Decision 8 — `ONI_*` env var prefix (OQ-5)

**Decided:** `ONI_HOOK_EVENT`, `ONI_AGENT_ID`, `ONI_AGENT_ROLE`; implementer added `ONI_PARENT_AGENT_ID` for completeness.
**Reasoning:** Namespaced, discoverable, matches project naming.

## Decision 9 — SessionStart fire-and-forget (OQ-6)

**Decided:** Don't await in constructor; spawn is non-blocking.
**Reasoning:** Session construction shouldn't block on arbitrary user scripts.

## Decision 10 — list_hooks from settings only (OQ-7)

**Decided:** S06 enumeration is settings-only.
**Reasoning:** Plugin-loader legacy hooks stay on their separate surface until S19 MCP consolidation.

## Decision 11 — Phase 2 execution (SELECTION)

**Decided:** Subagent-driven; single implementer.
**Reasoning:** S01-S05 precedent; S06 is bounded (~3000 LOC).

## Decision 12 — T8 runShellCommand (CLARIFICATION)

**Question:** BashController adaptation with `{stdin}` option vs direct `child_process.spawn`?
**Decided:** Direct spawn in `src/hooks/run-shell-command.ts`.
**Reasoning:** Implementer discovered BashController returns tool-tuned `CoreToolResult` shape, has no stdin path, and its treeKill helper is module-private. Direct spawn (~200 LOC) gives the hooks engine the raw `{exit_code, stdout, stderr, timed_out}` it needs. Kill escalation mirrors S04's pattern verbatim; documented duplication for future S04-exports refactor.

## Decision 13 — Phase 3 implementer deviations (consolidated CLARIFICATION)

**Decided:** APPROVED all 7.
**Reasoning:**
1. **`tool_start` fires on veto** — S05 precedent; llm-call announces intent before permission/hook gates; permission-aware UIs subscribe to `permission_denied`/`hook_blocked`.
2. **TurnStart after turn_start event** — ordering consistent (hooks observe after state surface).
3. **PostToolUse/Failure fire before unrecoverable halt** — tool ran; hooks observe the run result regardless of subsequent halt.
4. **`compaction_skipped_by_hook` payload includes `trigger`** — additive; helps UIs distinguish manual vs threshold compaction paths.
5. **compaction node accepts `emitDirect`** — consistent with S05 pattern; needed for synchronous event publication.
6. **`exit_code: null` on external abort** — robustness; not just timeout.
7. **emit side-effects dispatch BEFORE block decision surfaced** — enables "blocked with diagnostic broadcast" pattern; spec ambiguous, implementer chose useful semantic.
8. **`ONI_PARENT_AGENT_ID` added** (not in spec) — matches the four swarm-native channels exposed consistently.

None add scope beyond PRP.

## Decision 14 — Phase 4 branch completion (SELECTION)

**Decided:** Merge to umbrella with `--no-ff`.
**Reasoning:** PRP explicit.

## Decision 15 — Phase 5 optimization loop (DESIGN_APPROVAL / deferral)

**Decided:** DEFER.
**Reasoning:** S06 shipped fully green; 8 forward notes all point to S07/S09/S12 concerns or acknowledged documented limitations. Consistent with S01-S05 precedent.

## Phase 2 progress

**2/3 done**: S05 Permissions ✓, S06 Hooks ✓. Next: **S07 Skills v2** — the slice that consumes S06 infrastructure (skill-frontmatter-declared hooks flow directly into `settings.hooks.events[*]`).

**761+1 tests** on umbrella; zero regressions; swarm-native invariants held across every event surface.
