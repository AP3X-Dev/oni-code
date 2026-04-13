# S14 Plan — Coordinator Mode

T1..T10 all TDD. One commit per task (conventional: `feat(coordinator): S14 T<N> ...` / `docs(s14): ...`).

## T1 — Types + settings.coordinator + seed profiles

- Extend `types.ts`: `WorkerProfile`, `CoordinatorSettings`, `CoordinatorWorkerSpec`, `CoordinatorArgs`, `CoordinatorResult`, `CoordinatorWorkerResult`. Add `coordinator: CoordinatorSettings` to `Settings`.
- `defaults.ts`: seed `researcher` / `implementer` / `reviewer` profiles; scratchpad caps; `default_auto_background_after_ms: 30_000`.
- `validateWorkerProfile(profile, knownTools)` helper.
- Tests: `test/subagent/coordinator-profiles.test.ts` (~3 tests).

## T2 — Scratchpad core

- `src/subagent/scratchpad.ts` — class + `ScratchpadError`.
- Tests: `test/subagent/scratchpad.test.ts` (~4 tests): read/write round-trip, append concatenation, overflow unchanged-on-error, delete + keys/bytes accounting, snapshot.

## T3 — Scratchpad tools

- `src/tools/scratchpad.ts` — `ScratchpadRead/Write/Append/Delete` tool factories. Each tool reaches runtime via `deps.runtime()` and uses `deps.resolveScratchpad(coord_id)`.
- Register in `tools/index.ts` when `subagentRuntime` + coordinator settings present.
- Tests: `test/subagent/scratchpad-tools.test.ts` (~3 tests).

## T4 — Coordinator core

- `src/subagent/coordinator.ts` — `startCoordinator(runtime, args)` that:
  - Validates profiles, scratchpad_init sizes.
  - Creates or gets scratchpad on `runtime._scratchpads`.
  - Builds `SwarmTaskSpec[]` by merging profile + per-call overrides.
  - Injects `coordinator_id` + `worker_profile` into metadata.
  - Sets `coordinator_brief` state channel (via state_delta pathway or direct mutation of state snapshot; given runtime API, we emit it via `runtime._setCoordinatorBrief(brief)` helper — new tiny helper).
  - Dispatches via `runtime.runSwarm`, observes lifecycle events, maps to coordinator events.
- Runtime: expose `runtime.startCoordinator`, `runtime._scratchpads`, `runtime.coordinatorResolver(coord_id)`.
- Tests: `test/subagent/coordinator.test.ts` (~5 tests): profile resolution → merged spec, scratchpad_init seeded, metadata injection, auto_background default from profile, per-call override precedence.

## T5 — Lifecycle events + brief

- Emit `coordinator_started / completed / failed / backgrounded`.
- Set / clear `coordinator_brief` state channel.
- Tests: `test/subagent/coordinator-events.test.ts` (~3 tests).

## T6 — Abort + timeout + prune

- `runtime.pruneCoordinator({coordinator_id})` — terminal-only; drops scratchpad + meta.
- Coordinator-level abort via `registerAbortListener` — short-circuits any pending workers.
- `coordinator_timeout_ms` default from settings; overrideable per call.
- Tests: `test/subagent/coordinator-abort.test.ts` (~3 tests).

## T7 — StartCoordinator tool + nested rejection

- `src/tools/coordinator.ts` — tool factory + PARAMETERS schema.
- Register in `tools/index.ts` when coordinator-enabled.
- Add `StartCoordinator` to `settings.subagent.strip_tools_by_default` so workers don't inherit.
- Nested-coordinator rejection when profile's tool_allowlist includes `StartCoordinator` and `allow_nested_coordinators === false`.
- Tests: `test/subagent/coordinator-tool.test.ts` (~3 tests).

## T8 — RPC wiring

- `modes/rpc.ts`: add `onStartCoordinator`, `onScratchpad*`, `onListCoordinatorWorkers` to RpcContext. Register `start_coordinator`, `scratchpad_*`, `list_coordinator_workers` handlers.
- `runtime.ts` → in `wireRpcContext`-equivalent, wire the hooks.
- Tests: `test/rpc/coordinator.test.ts` (~2 tests).

## T9 — Integration gate

- `test/integration/slice-14-coordinator.test.ts` — real `AgentRuntime` parent + scripted-driver factory (mirrors S13 structure). Cover SCs 2, 4, 7, 10, 11 with N=3.

## T10 — Smoke + advisor log + summary + merge

- Full suite, smoke TS compile, write advisor log + summary, update NOTES, merge `--no-ff` to umbrella, delete slice branch.
