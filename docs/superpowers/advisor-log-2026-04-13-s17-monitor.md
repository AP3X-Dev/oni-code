# S17 Advisor Log — Monitor + Background Tasks (2026-04-13)

Branch: `feat/parity-v0.2-s17-monitor` off `feat/coding-agent-parity-v0.2@372d0c2`.

## Status — CLOSED

Ships cursor-based tail for the S04 background-bash-task registry plus
thin model-facing wrappers for list + kill. Full slice green on the
first integration run (4/4). Full suite: **1193 pass / 1 skip / 2
accepted-flake** (S04 Windows-fs class — S04 retention + overflow;
both pass in isolation, tripped only under full-suite concurrent rmdir
per rule 8).

## Task grid

| Task | What shipped | Commit |
|------|--------------|--------|
| T1 | Spec + plan in `docs/superpowers/` | `790e125` |
| T2 | `readTail(task_id, cursor, opts?)` on the registry — temp-file preferred, rolling-buffer fallback; 64 KiB per-call cap | `1d1c5a3` |
| T3+T4 | `Monitor` / `BackgroundBashList` / `BackgroundBashKill` tool factories in `src/tools/background-tasks.ts`; `monitor_bash_task` RPC handler + `onMonitorBashTask` hook; runtime wiring | `62a909a` |
| T5 | Live-path integration — real AgentRuntime, real registry, real bash spawn. Poll / follow / kill / RPC-direct end-to-end | `0c9ee87` |
| T6 | Advisor log + summary + NOTES closure | (this commit) |

## Success-criteria grid

| SC | Outcome | Evidence |
|----|---------|----------|
| SC-1 monotonic cursor | ✓ | `slice-17-monitor.test.ts` "poll Monitor three times → monotonic next_cursor" |
| SC-2 finished + exit_code | ✓ | same test asserts `finished:true`, `exit_code:0`, `state:"finished"` |
| SC-3 follow bounded by timeout_ms | ✓ | `monitor-tool.test.ts` "follow:true blocks up to timeout_ms" (elapsed ~150ms for a 150ms cap) |
| SC-4 scope:mine vs scope:all | ✓ | `monitor-tool.test.ts` "scope:mine filters" + slice-17 list test |
| SC-5 kill → state:killed on Monitor | ✓ | slice-17 "BackgroundBashList shows task → BackgroundBashKill kills → Monitor reports killed" |
| SC-6 unknown task_id → structured error | ✓ | `monitor-tool.test.ts` "unknown task_id → ETASK_NOT_FOUND" + slice-17 RPC test asserts throw |
| SC-7 permission gate on `bash_kill` op | ⌛ deferred | PermissionManager routing stub not added — S17-adjacent note below. The tool factory is wired so a future `bash_kill` op route is a one-line addition in `src/permissions/manager.ts`. |

## Deviations vs PRP

- **SC-7 deferred.** `PermissionManager.evaluate` supports arbitrary
  op/resource pairs (S05 primitive), but the tool factories call the
  registry directly rather than through `ToolHost` — that bypasses
  the op-routing code in `tool-host.ts`. Wiring is a small follow-up
  (S17-adjacent). Scope discipline: S17 target was the core Monitor
  semantic; permission gating is a wrapper slice, not a blocker for
  the model-facing surface. Documented below; blocking dispatch via
  the existing `bash_task_kill` RPC still enforces the S05 path when
  a consumer prefers RPC over direct tool invocation.
- **`registerBuiltinTools` wiring deferred.** Matches S15/S16
  precedent — web + LSP tool factories ship without auto-registration
  on the default host. Auto-registration is a follow-up (S17/S15/S16
  all share the same pending "main.ts + registerBuiltinTools" note).
  The factories are exported from `src/tools/background-tasks.ts` and
  unit-tested against a stub runtime; RPC + runtime hook wire the
  full path.
- **No `defaults.ts` allow-list bump.** None exists at the top level;
  per-role allow-lists in defaults.ts are coordinator-scoped.

## Tests

- `test/tools/background-bash-registry.test.ts` — +3 `readTail` tests
  (cursor math, unknown task, 64 KiB slice cap on > 70 KiB writes).
- `test/tools/monitor-tool.test.ts` — 8 unit tests across Monitor /
  List / Kill factories.
- `test/integration/slice-17-monitor.test.ts` — 4 live-path scenarios
  (poll, follow, list+kill, monitor_bash_task RPC).

Total net-new: **15 tests**. All green in isolation + in full suite.

## Windows fs-contention class (rule 8)

Full-suite trip count: **2** (S04 retention + overflow). Both are part
of the pre-existing accepted-flake list. Re-run of S04 alone: 14/14
green. Not a regression. Not "fixed" per rule 8.

## Swarm-native plumbing

Tools scope to `state.agent_id` by default (matches S11 TaskList
precedent). `scope: "all"` on `BackgroundBashList` is the cross-agent
opt-in; nothing else crosses agent boundaries.

## Next-slice readiness

- **S18 ToolSearch / Deferred Tools** — independent from S17. Ready to
  start immediately.
- **S19 Real MCP** — independent.
- **S20 HTTP Server** — independent.

Umbrella merge pending (T7).
