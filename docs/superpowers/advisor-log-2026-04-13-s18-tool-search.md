# S18 Advisor Log — ToolSearch / Deferred Tools (2026-04-13)

Branch: `feat/parity-v0.2-s18-tool-search` off `feat/coding-agent-parity-v0.2@c583f83`.

## Status — CLOSED

Ships a per-runtime `DeferredToolRegistry`, a pure `rankTools` helper,
a `ToolSearch` tool factory with `select:` + keyword + `+required`
query forms, and a `tool_search` RPC that routes through the runtime.
Full suite: **1211 pass / 1 skip / 3 accepted-flake** (S04 Windows-fs
class — retention + overflow + bash.test overflow; all pass in
isolation, tripped under full-suite concurrent rmdir per rule 8).
No regressions relative to S17 baseline.

## Task grid

| Task | What shipped | Commit |
|------|--------------|--------|
| T1 | Spec + plan in `docs/superpowers/` | `75a1d8d` |
| T2 | `DeferredToolRegistry` + `rankTools` + 8 unit tests | `1cb9030` |
| T3 | `makeToolSearchTool` factory + 6 unit tests | `5c83a39` |
| T4 | `tool_search` RPC + `onToolSearch` hook + `deferredTools` / `toolHost` accessors | `a6ebb27` |
| T5 | Live-path integration — 4 scenarios | `fe5c677` |
| T6 | Advisor log + summary + NOTES | (this commit) |

## Success-criteria grid

| SC | Outcome | Evidence |
|----|---------|----------|
| SC-1 add/has/!advertised | ✓ | `deferred-registry.test.ts` + `slice-18-tool-search.test.ts` "deferred tool is absent from toolHost schema" |
| SC-2 select:A,B with missing list | ✓ | `tool-search.test.ts` "select:A,B returns only named tools and lists missing" |
| SC-3 keyword token-hit ranking | ✓ | `deferred-registry.test.ts` + `tool-search.test.ts` ranking assertions |
| SC-4 `+required` filter | ✓ | `deferred-registry.test.ts` "filters by required tokens" |
| SC-5 promotion side-effect | ✓ | `slice-18-tool-search.test.ts` "RPC returns schema + promotes onto live host" |
| SC-6 max_results clamp | ✓ | `tool-search.test.ts` "max_results clamps to 25" + keyword test `max_results: 1` |
| SC-7 empty query EINVALID_ARG | ✓ | `tool-search.test.ts` "empty query → EINVALID_ARG" |
| SC-8 deferred plumbing via deps | ✓ | `slice-18-tool-search.test.ts` "without deferredTools wired → RPC throws" validates the opt-in contract |

## Deviations vs PRP

- **`registerBuiltinTools` auto-registration of ToolSearch deferred.**
  Matches S15/S16/S17 precedent — tool factories ship without being
  auto-registered on the default host. Wiring is a small slice (add
  `if (ctx.deferredRegistry) registry.register("ToolSearch", ...)`
  to `registerBuiltinTools`). Tests exercise the factory + RPC
  path directly; adding auto-registration is safe additive.
- **Token-overlap ranker only.** PRP called this out as a v0 scope
  choice. Embedding-based ranker hook point lives in NOTES.
- **ToolHost.dispatch vs. getHandler.** Integration test uses
  `getHandler(name)(args, state)` because ToolHost doesn't expose a
  single-call `dispatch`. Matches existing test precedent in the
  repo.

## Tests

- `test/tools/deferred-registry.test.ts` — 8 unit tests over registry
  + ranker.
- `test/tools/tool-search.test.ts` — 6 tool-factory unit tests.
- `test/integration/slice-18-tool-search.test.ts` — 4 live-path
  scenarios (schema hidden / RPC promotion / callable after
  promotion / unwired runtime throws).

Total net-new: **18 tests**. All green.

## Windows fs-contention class (rule 8)

Full-suite trip count: **3** (S04 retention, S04 overflow, bash.test
overflow — all from the accepted list). Not a regression. Not
"fixed" per rule 8.

## Next-slice readiness

- **S19 Real MCP** — ready. S18's DeferredToolRegistry will cleanly
  absorb MCP-surfaced tools (stdio/SSE/HTTP/WS transports register
  each server's toolset as deferred; ToolSearch pulls them on demand).
- **S20 HTTP Server** — independent, ready anytime.

Umbrella merge pending (T7).
