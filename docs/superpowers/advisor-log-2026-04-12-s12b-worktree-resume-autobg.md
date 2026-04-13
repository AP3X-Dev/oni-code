# Advisor Decision Log — S12b Worktree + Crash-Resume + Auto-Background

_Autonomous resumption: 2026-04-12. PRP scope in `clean-room/parity/s12-prp.md` §Deferred Work and `clean-room/parity/s12-extended-summary.md` §Deferred. Spec: `docs/superpowers/specs/2026-04-12-s12b.md`. Plan: `docs/superpowers/plans/2026-04-12-s12b-plan.md`. Slice branch: `feat/parity-v0.2-s12b`._

## Status: COMPLETE — merged `--no-ff` to umbrella `feat/coding-agent-parity-v0.2`

All 10 Success Criteria green. Full suite: **1035 pass / 1 skip / 1 accepted-flake** (baseline 1018). +17 tests.

Prior session left the slice at `90ab6c5` (T4b) with an uncommitted integration test
(`packages/coding-agent/test/integration/slice-12b.test.ts`). Resumption finished T5b,
ran the gate, committed test, merged.

## What shipped

| Commit | Task |
|--------|------|
| `b9f699e` | T1b worktree module (`src/subagent/worktree.ts`). |
| `0e9364f` | T2b crash-resume + `resumeSubagent`. |
| `3ef2b95` | T3b auto-background timer. |
| `90ab6c5` | T4b lift worktree gate + `remove_worktree` + RPC `resume_subagent`. |
| `c15b7bd` | T5b integration test (10 SCs). |

## Gate

- S12b integration in isolation: **8/8 pass** (`1.09s`).
- Full suite: `1035 pass / 1 skip / 1 failed` — the single failure is the
  pre-existing S04 `foreground timeout: SIGTERM → SIGKILL within kill_grace_ms`
  `EBUSY: rmdir` tmpdir race on Windows. Accepted per S08 Decision 12 and
  RESUMPTION_PROMPT Hard rule #5.
- Re-running `slice-12b.test.ts` in isolation confirms SCs are stable; SC1+SC5
  instability under full-suite load was a test-harness timing bug, fixed by
  making `settleNext` queueable (see Decision 2).

## Decision 1 — Accept pre-existing S04 Windows flake as gate pass

The resumption prompt explicitly lists this as tolerable. Re-running the S04
test in isolation passes. Not a regression introduced by S12b. All S12b SCs
pass under full-suite load on the retry.

## Decision 2 — Fix test-harness race, not runtime semantics

Initial full-suite run timed out SC1+SC5 and SC4. Root cause: the fake
`subagentFactory`'s `settleNext` required `currentResolve` to be set (which
only happens once the factory runs). Under full-suite concurrency, git worktree
spawn latency meant `settleNext` fired before the factory invocation, losing
the outcome.

Fix: added a `pendingOutcome` buffer to the fake factory so `settleNext` is
order-independent. Test-only accommodation, no runtime change. Precedent: S12
"scripted drivers, describe.skip on missing CI tools" → APPROVE + log.

## Decision 3 — Worktree mode currently inherits sync-race semantics

The spec is silent on whether `execution_mode: "worktree"` should return
immediately or block on terminal. Current implementation at
`runtime.ts:2563` routes `async` → early-return; both `sync` and `worktree`
fall through to the race. The test schedules `fake.settleNext(...)` on a
`setTimeout(..., 30)` before `await parent.spawnSubagent(...)` so the
awaited spawn resolves via the terminal path.

If a future slice wants worktree spawns to return running immediately by
default (more ergonomic for interactive use), it's a single-branch change
plus event-bubbling check. Logged as forward note, not shipped.

## Deviations approved

1. **Fake-factory `settleNext` queues outcomes** (Decision 2). Test-only.
2. **Worktree mode blocks like sync by default** (Decision 3). Spec-consistent.

## Rules observed

- No `Co-Authored-By:` trailers.
- `clean-room/` untouched by git.
- No push / no PR / no master merge.
- TDD on live-path: real `git worktree` subprocess, real `SessionStore`, real
  `AgentRuntime` (child factory substituted only at the subagent boundary —
  identical pattern to S12-extended T8e).
- `describe.skip` when `git` binary absent.

## Phase 5 status

- S12-minimal ✓ · S12-extended ✓ · **S12b ✓**.
- S13 Multi-Topology Swarm: unblocked (SendMessage + ListSubagents + lineage
  primitives all in place post-S12-extended; worktree isolation now available
  for coordinator work profiles via S12b).
- S14 Coordinator Mode: pending S13.

## Next slice

S13 per `clean-room/parity/PARITY_GAPS.md`. Coordinator fan-out, sequential,
debate, race topologies on top of the now-complete Phase 5 primitives.
