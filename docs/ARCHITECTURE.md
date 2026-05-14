# Architecture

High-level map of how the `oni` coding agent is wired, with an emphasis on the module boundaries that matter when extending it. Keep this current with the code — the optimizer loop's Mode B pass treats drift here as a real finding.

## Core pipeline

```
CLI / RPC / HTTP ─┬─► main.ts (mode dispatch) ─► bootstrapSession
                  │        │
                  │        └─► SessionStore (SQLite append-only tree)
                  │
                  ├─► buildAgentStack → ToolHost, PermissionManager, HooksEngine,
                  │                     SkillRegistry, BashRegistry, BashController,
                  │                     RollbackLedger
                  │
                  └─► compileCodingAgentGraph (oni.bot/core StateGraph)
                          │
                          └─► AgentRuntime (per-session) — prompt/abort/compact/
                                              subagent orchestration
```

Every live turn flows through a compiled graph, executed by an `AgentRuntime` over a mutable `threadId`. Subagents are their own `AgentRuntime` instances whose `parent_thread_id` is the spawning thread. The SessionStore holds both the thread tree and the append-only entry log.

## Transports

The agent currently ships four transports, all landing at the same `AgentRuntime` surface:

| Transport | Entry | Notes |
|---|---|---|
| Print mode | `main.ts::runPrintTurn` | One-shot; OutputGuard framing (text or JSON lines). |
| RPC over stdio | `main.ts::runRpcTurn` → `runRpcServer` | Line-delimited JSON-RPC; long-lived. |
| HTTP REST + SSE | `src/http/server.ts`, `src/http/local-server.ts` | `oni serve` local AG3NT UI bridge; `POST /v1/session/:id/message`, `GET /v1/session/:id/events`. |
| WebSocket | `src/http/server.ts` + `src/http/websocket.ts` | `GET /v1/session/:id/ws` upgrade; same event shape as SSE. |

All four reuse the same `bootstrapSession` factory (v0.2 consolidation). The only mode-specific wiring is the I/O loop and the event-emit routing (OutputGuard vs. RpcContext vs. SessionPool).

## HTTP transport: single-process ownership

**This is the most important architectural boundary to understand for v0.3 planning.** The HTTP server in `src/http/` defaults to single-process. The v0.2 hardening pass (opt(24)–opt(26)) extracted swap-in seams so a v0.3 deploy plugs in Redis / Postgres / NATS impls without touching `createHttpServer`.

For local AG3NT UI use, `oni serve` wraps this embeddable server and defaults
to the `codex/default` provider. It can also run through `claude-code/default`.
Those CLI-backed providers are intentionally server-side: the browser only
holds an Oni-local API key, while subscription auth remains in the installed
Codex or Claude Code CLI login. AG3NT is a bundled frontend (esbuild + Tailwind
CLI) that talks to `oni serve` over `fetch` +
`EventSource` — `POST /v1/task`, `GET /v1/session/:id/events`, the typed
local helpers `GET /v1/ag3nt/projects` + `POST /v1/ag3nt/result`, and a per-run
`.ag3nt/results/<run-id>.json` handoff. The `plan_then_build` route launches
separate planner / implementer / reviewer / tester sessions through the same
local server with file-ownership and reviewer/tester veto enforced before
final preview. A Playwright harness drives the bundled UI against a fake
backend (`npm run ag3nt:harness`).

| Concern | Interface | Default impl | Status |
|---|---|---|---|
| Session ownership | `SessionOwnershipStore` | `InMemoryOwnershipStore` or `SqliteOwnershipStore` (via `SessionStore.ownershipStore()`) | v0.3-ready seam; SQLite impl is durable across restart |
| Rate-limit token buckets | `RateLimitStore` | `InProcessRateLimitStore` | v0.3-ready seam; in-process default |
| SSE + WebSocket connections | `ConnectionRegistry` | `InProcessConnectionRegistry` | v0.3-ready seam; in-process default |
| Storage health observability | `StorageHealth` | `DefaultStorageHealth` / `NO_OP_STORAGE_HEALTH` | Always in-process; fans `storage_degraded` / `storage_recovered` out through the pool |
| Per-session event replay buffer | `SessionPool` | Fixed-capacity ring buffer (Opt-8 Item #16) | Still in-process |
| Scoped API keys | boot-time `apiKeys` config | In-memory key→scope table | Unchanged; shared storage deferred to v0.3 |

As of the v0.2 hardening pass, four of the six concerns have swap-in seams. A v0.3 deploy plugs in Redis / Postgres / NATS impls without touching `createHttpServer`. The remaining two — event replay buffer and API-key registry — stay in-process until a concrete v0.3 requirement surfaces.

Scaling beyond a single process is still **not turned on by default**. The remaining boundary moves:

1. **Session ownership** → production wiring already supports `SqliteOwnershipStore` for same-host multi-worker; Redis / Postgres advisory locks plug into the same `SessionOwnershipStore` interface for multi-host.
2. **Rate-limit tokens** → a shared token source (Redis `INCR` with TTL) behind the `RateLimitStore` interface so the per-key budget doesn't 2× when worker count doubles.
3. **Event fan-out** → a pub/sub layer (Redis Streams, NATS) behind the `ConnectionRegistry` interface so an SSE/WS subscriber on worker A can see events emitted by worker B.
4. **Replay buffer** → durable per-session log, since in-process ring buffer is lost on worker crash.
5. **API keys + scopes** → shared storage; currently loaded once at boot.

The current posture is intentional: single-process-by-default keeps the failure modes legible and the local development story fast; the seams let a v0.3 deploy scale horizontally without source surgery.

## Storage

`SessionStore` (`src/session-store.ts`) is a thin better-sqlite3 wrapper that treats sessions as an append-only thread tree. Key properties:

- Every `SessionEntry` carries `thread_id` + `parent_id`. Forks and compactions are entries, not distinct tables.
- Reads are mostly linear scans (`entries(thread_id)`); heavy hot paths (steering queue drain, tool-use-id lookup) rely on this staying cheap.
- Writes are synchronous. This is fine for CLI use (<1 ms under any realistic load) but is a latency floor for the HTTP transport under concurrent sessions.
- The async-journal refactor (backlog item #15) is the deferred v0.3 work that lifts this floor.

## Subagent surface

`AgentRuntime` owns the `_subagents` / `_resumableSubagents` / `_scratchpads` / `_coordinators` Maps plus the `_abortListeners` set. Ops are factored out into `src/subagent/subagent-ops.ts` (spawn/resume/wait/sendMessage/prune/list) + `src/subagent/coordinator.ts` + `src/subagent/swarm.ts`. The `_internals()` / `_internalsMut()` boundary (`src/runtime-internals.ts`) is a typed view that replaces the previous `(parent as unknown as { deps: ... })` casts; ops modules consume it, no other callers should.

ADR 0007 defers the service split indefinitely. `_internals()` / `_internalsMut()` is the accepted internal ops-module boundary until a concrete driver appears: a new runtime host, cross-process subagents, or SDK consumers that need replaceable runtime services.

## Graph + state channels

`src/state.ts` defines the `CodingAgentState` channels consumed by the StateGraph nodes under `src/nodes/*.ts`. Swarm-native invariants (`agent_role`, `agent_id`, `parent_agent_id`) have carried since S01 — not retrofits. Any new channel or node lands as part of the vertical slice that introduces it; no "wire it up next pass" debt.

## Cross-reference

- Per-slice PRPs: `clean-room/parity/` (gitignored).
- ADRs: `docs/adr/`.
- v0.2 optimizer (core runtime): `docs/prompts/oni-coding-agent-v0.2-optimizer.md` + `-log.md`.
- Local agent productionization optimizer (AG3NT + Codex + crucible): `docs/prompts/oni-local-agent-optimizer.md` + `-log.md`.
- Crucible harness: `docs/CRUCIBLE.md`, executable runner under `crucible/`.
- AG3NT browser surface: `AG3NT UI/README.md` + `AG3NT UI/tests/ag3nt-harness.spec.mjs`.
- Parity roadmap: `clean-room/parity/PARITY_GAPS.md`.
