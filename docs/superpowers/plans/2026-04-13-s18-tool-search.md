# S18 — ToolSearch / Deferred Tools (Plan)

One commit per task.

## T1 — docs

Spec + plan in `docs/superpowers/`. PRP in `clean-room/parity/s18-prp.md`.

## T2 — DeferredToolRegistry + rankTools (TDD)

- `src/tools/deferred-registry.ts` — new. Class + pure `rankTools` helper.
- Tests: `test/tools/deferred-registry.test.ts` —
  - `add` → `has` / `get`
  - `rankTools` ordering + zero-score drop
  - `+token` required filtering
  - `promote` side-effect on target registry + removal from pool
  - idempotent promote

## T3 — ToolSearch tool factory (TDD)

- `src/tools/tool-search.ts` — new. `makeToolSearchTool` +
  `TOOL_SEARCH_PARAMETERS`.
- Two dep shapes: `registry` (for DeferredToolRegistry) +
  `target` (for `DynamicToolRegistry | ToolHost`) — tool factory
  calls both.
- Tests: `test/tools/tool-search.test.ts` —
  - `select:A,B` path (happy + missing)
  - keyword path (ranking + `max_results` clamp)
  - `+required` path
  - empty query → `EINVALID_ARG`
  - promotion observed on target

## T4 — registerBuiltinTools integration (TDD)

- `src/tools/index.ts` — accept `ctx.deferredRegistry?`. When set,
  register the `ToolSearch` tool on the active registry (never
  deferred itself).
- `src/modes/rpc.ts` — add `onToolSearch` hook + `tool_search`
  handler.
- `src/runtime.ts` — wire `onToolSearch` inside `wireRpcContext`.
- Tests: extend `test/tools/tool-search.test.ts` with a
  `ToolHost`-integration scenario.

## T5 — live-path integration

- `test/integration/slice-18-tool-search.test.ts` — real `ToolHost` +
  `DeferredToolRegistry` + scripted driver. Scenarios (N=3):
  1. Register a deferred tool, confirm `toolHost.asSchema()` excludes
     it.
  2. Call ToolSearch via the driver, observe tool result with the
     schema + promotion side-effect.
  3. Follow-up turn — LLM sees the promoted tool in its advertised
     schema; scripted driver calls the promoted tool; it executes.

## T6 — full suite + closure

- `npm test` — expect new suites green plus accepted-flake class.
- Advisor log + summary + NOTES closure.

## T7 — merge

`git merge --no-ff feat/parity-v0.2-s18-tool-search` into umbrella.
Delete slice branch.
