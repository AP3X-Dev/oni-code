# S13 Advisor Log — Multi-Topology Swarm

Date: 2026-04-12. Branch: `feat/parity-v0.2-s13-swarm-topologies` off umbrella
`feat/coding-agent-parity-v0.2` at `5330b78`.

## Outcome

- **Slice green end-to-end.** All 12 PRP SCs covered.
- **Suite: 1062 pass / 1 skip / 1 accepted-flake** (S04
  `finished_task_retention_sec=0` under full-suite contention; pre-existing
  per Hard rule #5). Baseline was 1035 → +27 new tests across T1–T9.
- All 6 swarm test files green in isolation:
  - `test/subagent/swarm-types.test.ts` (2 tests)
  - `test/subagent/swarm-fanout.test.ts` (3)
  - `test/subagent/swarm-sequential.test.ts` (3)
  - `test/subagent/swarm-race.test.ts` (2)
  - `test/subagent/swarm-debate.test.ts` (2)
  - `test/subagent/swarm-abort.test.ts` (2)
  - `test/tools/swarm-tool.test.ts` (6)
  - `test/integration/slice-13-swarm.test.ts` (5)

## Task Table

| Task | Status | Tests | Notes |
|------|--------|-------|-------|
| T1 — types + settings + RPC scaffold | ✓ | 2 | `settings.swarm.{default_timeout_ms, race_loser_grace_ms, allow_nested, debate_judge_prompt_template}`; `onRunSwarm` hook + `run_swarm` handler with envelope normalization. |
| T2 — fan_out topology | ✓ | 3 | `src/subagent/swarm.ts` core. Worker metadata stamped with `swarm_id` + `swarm_index`. Lifecycle events bubble via `parent.deps.emit`. |
| T3 — sequential | ✓ | 3 | Summary handoff into next task's prompt as `\n\n[Prior task summary: <s>]`. Stop-on-fail vs `continue_on_error: true`. |
| T4 — race | ✓ | 2 | First completed wins; losers cancelled via `abortSubagent("race_lost")`; best-effort wait `race_loser_grace_ms`. `swarm_timeout_ms` → `status: "timed_out"`. |
| T5 — debate | ✓ | 2 | Contender fan-out → judge synthesis using `settings.swarm.debate_judge_prompt_template` ({N}+{ANSWERS}). `winner: <index>` regex; parse failure → `winner_index: -1`, status `completed`. |
| T6 — abort + lifecycle order | ✓ | 2 | Added `runtime.registerAbortListener` so swarm catches mid-flight aborts (the `_subagents`-only cascade missed workers spawned during the abort window). `endEventType` helper unifies aggregate→event mapping. |
| T7 — `Swarm` tool + nested rejection | ✓ | 6 | `src/tools/swarm.ts`. Schema validation. `ESWARM_NESTED_FORBIDDEN` when worker requests `Swarm` in allowlist with `allow_nested: false`. `Swarm` added to `strip_tools_by_default`. |
| T8 — RPC handler | ✓ | 2 | `ctx.onRunSwarm` wired in `wireRpcContext`. RPC envelope tests confirm topology validation + dispatch. |
| T9 — integration gate | ✓ | 5 | SCs 1, 3, 6, 10, 11 end-to-end with real AgentRuntime + real SessionStore + scripted factory workers. fan_out/race N=3. |
| T10 — log + summary + NOTES + merge | ✓ | — | This file. |

## SC Coverage Grid (12 / 12)

| SC | Topology | Test | Status |
|----|----------|------|--------|
| 1  | fan_out happy N=3 | swarm-fanout SC1 + integration SC1 | ✓ |
| 2  | fan_out partial failure | swarm-fanout SC2 | ✓ |
| 3  | sequential summary handoff | swarm-sequential SC3 + integration SC3 | ✓ |
| 4  | sequential stop-on-fail | swarm-sequential SC4 | ✓ |
| 5  | sequential continue_on_error | swarm-sequential SC5 | ✓ |
| 6  | race winner cancels losers | swarm-race SC6 + integration SC6 | ✓ |
| 7  | race timeout / no winner | swarm-race SC7 | ✓ |
| 8  | debate judge winner parse | swarm-debate SC8 | ✓ |
| 9  | debate parse failure | swarm-debate SC9 | ✓ |
| 10 | parent abort propagation | swarm-abort SC10 + integration SC10 | ✓ |
| 11 | lifecycle event ordering | swarm-fanout SC11 + integration SC11 | ✓ |
| 12 | nested swarm rejected | swarm-tool ESWARM_NESTED_FORBIDDEN | ✓ |

## Key Decisions

1. **Worker default `execution_mode: "async"`.** Matches OQ-2. The orchestrator
   uses `waitSubagent` to await terminals and lifecycle events bubble in real
   time. Sync workers are still permitted per task.
2. **Worker `auto_background_after_ms: null`.** The swarm orchestrator manages
   timing via `swarm_timeout_ms`; auto-background would muddy the
   per-worker terminal semantics.
3. **`runtime.registerAbortListener` introduced.** New surface added to support
   the swarm's parent-abort propagation. The existing `runtime.abort()` only
   cascaded into `_subagents` already in the map, missing workers spawned
   between `Promise.all(map)` dispatch and registration. Listener fires
   synchronously from inside `abort()` and resolves the swarm's `abortP`
   immediately. `runtime.isAborted` getter exposes the same flag for one-shot
   checks.
4. **Outer race wraps non-race topologies.** fan_out / sequential / debate run
   their body Promise alongside `timeoutP` and `abortP`. Race owns its own
   tighter scheduling (winner detection + loser-cancel) so doesn't go through
   the outer wrapper.
5. **Debate judge index = `tasks.length`.** Judge appears at the end of the
   `tasks` array in `SwarmResult` so the contenders' indices map directly to
   the `winner: <index>` regex output.
6. **`Swarm` added to `strip_tools_by_default`.** Workers do not inherit
   nesting capability without explicit opt-in.

## Deviations approved

1. **Test-only `setTimeout` settlement scheduling.** Same pattern as S12b — a
   fake factory queues outcomes that may settle before the orchestrator
   awaits, by buffering `pending` outcomes per index. Approved (test
   accommodation; no runtime change).
2. **`runtime.registerAbortListener` is a new public surface.** Genuine API
   gap surfaced by the test coverage. Approved per the deviation precedent
   ("genuine API gaps in prior slices surfaced by current work →
   APPROVE + log + add to NOTES"). Logged as `[S13-adjacent]`.

## Forward (S13-adjacent) notes

- **Topology-result cache (task-hash → TTL)** — explicitly deferred per PRP.
  Add when fan_out usage demands it.
- **Multi-round debate** — single judge round only. Iterative
  propose/critique/refine deferred until usage demands it.
- **Nested swarm opt-in** — `allow_nested: false` ships off; flipping
  on requires extra plumbing for cycle detection (a worker swarming back to
  its grandparent topology). Defer until S14 coordinator pattern lands —
  worker profiles will shape what nesting actually means.
- **`runtime.registerAbortListener`** — currently swarm-only consumer. S14
  coordinator scratchpad tooling will likely register the same hook so
  scratchpad coordination drains on parent abort.
- **`runtime.isAborted` getter** — added with the listener; not yet used
  externally. Convenient one-shot probe in tests + future patterns.

## Next slice

S14 Coordinator Mode unblocked. Builds on the S13 swarm primitive +
S12-extended SendMessage/ListSubagents/lineage. The coordinator pattern
adds restricted-tool worker profiles + scratchpad sharing on top of the
swarm topologies; no new orchestration primitives required.
