# Advisor Decision Log — S14 Coordinator Mode (Phase 5 finale)

_PRP: `clean-room/parity/s14-prp.md`. Spec: `docs/superpowers/specs/2026-04-12-s14-coordinator-mode.md`. Plan: `docs/superpowers/plans/2026-04-12-s14-coordinator-mode.md`. Slice branch: `feat/parity-v0.2-s14-coordinator-mode` (merged + deleted)._

## Status: COMPLETE — Phase 5 CLOSED

All 13 Success Criteria green. Full suite: **1100 pass / 1 skip / 1 accepted-flake** (baseline 1063). +37 tests.

Execution history: an initial autonomous subagent dispatch shipped T1–T8 and wrote the untracked T9 integration test before the Agent tool returned an empty result (infrastructure hiccup, not a test failure). The main session picked up directly — ran T9 in isolation (5/5 green), ran the full suite, committed T9, wrote this log + summary + NOTES closure, merged `--no-ff`.

## What shipped

| Commit | Task |
|--------|------|
| `68e9635` | Spec + plan. |
| `c2f723f` | T1 types + `settings.coordinator` + seed profiles. |
| `4078d09` | T2 Scratchpad core with size caps. |
| `8fec3c0` | T3 Scratchpad tool wrappers. |
| `f6b8619` | T4 `startCoordinator` + runtime surface + scratchpad lifecycle. |
| `9a34822` | T5 lifecycle events + `coordinator_brief` channel + live-tools allowlist intersection. |
| `524fa0d` | T6 abort cascade + `coordinator_timeout` + `pruneCoordinator`. |
| `b50cbb1` | T7 `StartCoordinator` tool + Scratchpad tool registration on worker toolhost. |
| `2fe7be4` | T8 RPC handlers + `wireRpcContext` bindings. |
| `9bc4baf` | T9 integration gate — N=3 real runtimes, SCs 2/4/7/10/11. |

## Gate

- S14 integration isolation: **5/5 pass** (`460ms`).
- Full suite: `1100 pass / 1 skip / 1 failed`. The single failure is the
  pre-existing S04 `finished_task_retention_sec=0: registry drops entry and
  unlinks temp file` — Windows tmpdir `EBUSY` rmdir race, accepted per
  RESUMPTION_PROMPT Hard rule #5 and S08 Decision 12.

## Decision 1 — Accept pre-existing S04 retention flake as gate pass

Same precedent as S12b / S13. Not a regression from S14; S04 retention test is
a known Windows fs race against vitest's forked-pool tempdir cleanup. Re-run
in isolation passes.

## Decision 2 — Profile `tool_allowlist` intersects with live tool registry at spawn time

Seed profiles reference tools (`read_file`, `grep_files`, `find_files`,
`list_dir`, `write_file`, `edit_file`, `bash`, `task_*`, `ScratchpadRead`,
`ScratchpadWrite`, `ScratchpadAppend`, `ScratchpadDelete`) that may not all
be registered in a given runtime — user settings or upstream slices may strip
some. Rather than failing validation at profile-registration time, the
coordinator resolves profile allowlist → `intersection(profile.tool_allowlist,
runtime.availableTools + explicit scratchpad tools)` at worker spawn.

**Why:** matches the `strip_tools_by_default` precedent from S12. Profiles
are declarative configs; the runtime resolves them against its live tool
surface. Strict validation would make profiles fragile across installs.

## Decision 3 — Auto-backgrounded workers terminal-for-aggregation

A worker whose `auto_background_after_ms` fires keeps running + emitting
events but surfaces to the coordinator as `status: "backgrounded"`. The
coordinator's fan_out / sequential aggregation treats this as a terminal
state for the purpose of "coordinator done" — otherwise a coordinator with a
long-running worker would block indefinitely past `coordinator_timeout_ms`.

Consumers that need the real final outcome of a backgrounded worker use
`ListSubagents({scope: "lineage"})` after the coordinator returns. Events
continue streaming; the subagent's final `subagent_end` still fires.

## Decision 4 — Scratchpad is in-memory only

The PRP marks persistence out-of-scope. Scratchpad lives on parent runtime's
`_scratchpads: Map<coordinator_id, Scratchpad>` and is gone if the parent
process restarts. Logged as `[S14-adjacent]` forward note — persistence
becomes meaningful when coordinator sessions cross crashes, which ties to
S12b's crash-resume path for subagents. Deferred until a consumer actually
needs it.

## Deviations approved

1. **Live-tools allowlist intersection** (Decision 2). Spec-consistent extension.
2. **Auto-bg as terminal-for-aggregation** (Decision 3). Spec-consistent extension; explicitly documented so consumers know to poll via `ListSubagents` for final outcomes.
3. **Test-only fake-factory pending-outcome buffering** in T9. Matches S12b
   Decision 2 and S13 test-harness precedent. Not a runtime change.

## Rules observed

- No `Co-Authored-By:` trailers.
- `clean-room/` untouched by git (PRP / summary stay local).
- No push / no PR / no master merge. Slice → umbrella `--no-ff` only.
- TDD on live-path: real `SessionStore`, real `PermissionManager`, real parent
  `AgentRuntime`; child factories scripted at the subagent boundary (identical
  to S12-extended T8e / S12b T5b / S13 T9 pattern).
- Conventional commits with scope `coordinator` / `s14`.
- S13-adjacent APIs reused, not re-invented: `runtime.registerAbortListener`,
  `runtime.isAborted`, `state.coordinator_brief`, `runtime.runSwarm`.

## Phase 5 status — CLOSED

| Slice | Status |
|-------|--------|
| S12-minimal | ✓ (merge `fce4e5c`) |
| S12-extended | ✓ (merge `2a36ab9`) |
| S12b | ✓ (merge `5330b78`) |
| S13 | ✓ (merge `c752381`) |
| **S14** | **✓ (merge `<this>`)** |

## Phase 6 readiness — UNBLOCKED

Per `clean-room/parity/PARITY_GAPS.md` §Phase 6, these slices are
independently parallelizable; serialize merges to umbrella.

| Slice | Dep | Status |
|-------|-----|--------|
| S15 LSP Tool | independent | ready |
| S16 Web Tools | independent | ready |
| S17 Monitor + Background Tasks | independent | ready |
| S18 ToolSearch / Deferred Tools | S07 + ideally S19 | partially ready |
| S19 Real MCP | independent | ready |
| S20 HTTP Server | Phase 5 stable | ready |

## Forward notes (see NOTES `[S14-adjacent]`)

- Remote / distributed coordinators.
- Scratchpad persistence across process restart.
- Worker-profile hot-reload from settings without runtime recreate.
- Nested-coordinator cycle detection (when `allow_nested_coordinators: true` is eventually flipped).
- `runtime.listCoordinatorWorkers` currently returns live snapshot only;
  historic view via `ListSubagents({scope: "lineage"}) + filter on
  metadata.coordinator_id`.

## Next slice

S15 LSP Tool per `clean-room/parity/PARITY_GAPS.md` §Phase 6.
