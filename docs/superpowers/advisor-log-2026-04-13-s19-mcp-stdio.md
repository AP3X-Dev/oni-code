# S19-minimal Advisor Log — Real MCP (stdio) (2026-04-13)

Branch: `feat/parity-v0.2-s19-mcp-stdio` off `feat/coding-agent-parity-v0.2@32fda6c`.

## Status — CLOSED

Ships **stdio transport** + **tools discovery/invocation** composed
with S18's `DeferredToolRegistry`. Follows the S12 narrowing
precedent; SSE / HTTP / WS / resources / prompts / elicitation
remain for S19-extended slices. Full suite:
**1229 pass / 1 skip / 2 accepted-flake** (S04 retention + overflow,
Windows-fs contention class per rule 8). Up from 1211 baseline — net
**+18 green tests**.

## Task grid

| Task | What shipped | Commit |
|------|--------------|--------|
| T1 | Spec + plan in `docs/superpowers/` | `e232086` |
| T2 | `McpStdioClient` + mock server + 8 unit tests | `7755c28` |
| T3 | `McpBridge` + 6 unit tests | `d3af09e` |
| T4 | `mcp_list_servers` / `mcp_list_tools` RPC + `mcpBridge` runtime accessor | `f407bc1` |
| T5 | Live-path integration — 4 scenarios | `7f32270` |
| T6 | env-centralization fix + timeout-test hardening for Windows load | `1435f32` |
| T7 | Advisor log + NOTES + merge | (this commit) |

## Success-criteria grid

| SC | Outcome | Evidence |
|----|---------|----------|
| SC-1 initialize handshake | ✓ | `stdio-client.test.ts` "initialize() returns serverInfo" |
| SC-2 listTools parse | ✓ | `stdio-client.test.ts` + `no-tools` coverage |
| SC-3 callTool round-trip | ✓ | `stdio-client.test.ts` "callTool() round-trips args" |
| SC-4 deferred registration prefix | ✓ | `bridge.test.ts` "connect() registers deferred tools prefixed" |
| SC-5 handler routes through client | ✓ | `bridge.test.ts` + `slice-19-mcp.test.ts` "promoted handler executes on the mock" |
| SC-6 disconnect tears down cleanly | ✓ | `slice-19-mcp.test.ts` "disconnect → promoted handler surfaces EMCP_DISCONNECTED" |
| SC-7 fail-init → EMCP_CONNECT_FAILED | ✓ | `bridge.test.ts` + slice-19 "fail-init connect leaves deferred registry empty" |
| SC-8 mcp_list_servers + mcp_list_tools RPC | ✓ | `slice-19-mcp.test.ts` RPC test |

## Deviations vs PRP

- **`registerBuiltinTools` auto-registration deferred.** Matches
  S15/S16/S17/S18 precedent — bridge is wired via deps and RPC; the
  two read-side introspection RPCs are enough for consumers, and
  ToolSearch surfaces the tools once the bridge has populated the
  deferred registry. Auto-register-on-host is additive.
- **DeferredToolRegistry doesn't expose `delete`.** Disconnect
  relies on the handler-returns-EMCP_DISCONNECTED convention. Adding
  `deferred.delete(name)` is a 5-line S18-adjacent follow-up.
- **Slow-call mock delay bumped to 15 s.** Originally 3 s; the
  timeout-test's 200 ms ceiling was racing with spawn latency under
  full-suite Windows load. Bumping mock delay + setting the test's
  request timeout to 2 s decouples spawn-time from the assertion.

## Tests

- `test/mcp/mock-server.mjs` — fixture; scripted MCP server with
  MOCK_MODE env-driven behavior.
- `test/mcp/stdio-client.test.ts` — 8 unit tests (handshake, listTools,
  callTool, rejection paths, timeout, close idempotency).
- `test/mcp/bridge.test.ts` — 6 unit tests (connect/disconnect,
  registration, invalid-id, duplicate-id, fail-init, EMCP_DISCONNECTED).
- `test/integration/slice-19-mcp.test.ts` — 4 live-path scenarios
  (end-to-end ToolSearch + MCP, RPC introspection, disconnect,
  fail-init).

Total net-new: **18 tests** (+ fixture). All green in full suite
(re-run after T6 hardening).

## Windows fs-contention class (rule 8)

Full-suite trip count after T6: **2** (S04 retention, S04 overflow).
Not regressions. Not "fixed" per rule 8.

## Next-slice readiness

- **S19-extended** (SSE / HTTP / WS transports) — independent of the
  stdio client code path; can register alongside.
- **S19b** (MCP resources) — adds `resources/list` + `resources/read`
  RPCs; orthogonal to tools path.
- **S19c** (prompts + elicitation) — needs server→client notification
  handling; current client only does request/response correlation.
- **S20 HTTP Server** — independent.

Umbrella merge pending (T7).
