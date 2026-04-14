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
| HTTP REST + SSE | `src/http/server.ts` | `POST /v1/session/:id/message`, `GET /v1/session/:id/events`. |
| WebSocket | `src/http/server.ts` + `src/http/websocket.ts` | `GET /v1/session/:id/ws` upgrade; same event shape as SSE. |

All four reuse the same `bootstrapSession` factory (v0.2 consolidation). The only mode-specific wiring is the I/O loop and the event-emit routing (OutputGuard vs. RpcContext vs. SessionPool).

## HTTP transport: single-process ownership

**This is the most important architectural boundary to understand for v0.3 planning.** The HTTP server in `src/http/` is explicitly single-process. Every stateful concern lives in-process:

| Concern | Owner | Where to find it |
|---|---|---|
| Session ownership | `SessionPool` | `src/http/session-pool.ts` |
| Rate-limit token buckets | `src/http/rate-limit.ts` | In-memory `Map<apiKey, Bucket>` |
| SSE subscribers | `SessionPool.subscribers` | Per-entry `Set<EventSubscriber>` |
| WebSocket connections | `src/http/websocket.ts` | Per-connection closures over pool entries |
| Per-session event replay buffer | `SessionPool` | Fixed-capacity ring buffer (Opt-8 Item #16) |
| Scoped API keys | `src/http/scope.ts` | In-memory key→scope table |

Scaling beyond a single process is **not supported** and would require the following boundary moves:

1. **Session ownership** → a shared coordinator (Redis, Postgres advisory locks, etc.) so only one worker owns a given `session_id` at a time.
2. **Rate-limit tokens** → a shared token source (Redis `INCR` with TTL) so the per-key budget doesn't 2× when worker count doubles.
3. **Event fan-out** → a pub/sub layer (Redis Streams, NATS) so an SSE/WS subscriber on worker A can see events emitted by worker B.
4. **Replay buffer** → durable per-session log, since in-process ring buffer is lost on worker crash.
5. **API keys + scopes** → shared storage; currently loaded once at boot.

None of these are in v0.2. They are candidates for v0.3 if someone needs horizontal scaling. The current posture is intentional: single-process keeps the failure modes legible and the local development story fast.

## Storage

`SessionStore` (`src/session-store.ts`) is a thin better-sqlite3 wrapper that treats sessions as an append-only thread tree. Key properties:

- Every `SessionEntry` carries `thread_id` + `parent_id`. Forks and compactions are entries, not distinct tables.
- Reads are mostly linear scans (`entries(thread_id)`); heavy hot paths (steering queue drain, tool-use-id lookup) rely on this staying cheap.
- Writes are synchronous. This is fine for CLI use (<1 ms under any realistic load) but is a latency floor for the HTTP transport under concurrent sessions.
- The async-journal refactor (backlog item #15) is the deferred v0.3 work that lifts this floor.

## Subagent surface

`AgentRuntime` owns the `_subagents` / `_resumableSubagents` / `_scratchpads` / `_coordinators` Maps plus the `_abortListeners` set. Ops are factored out into `src/subagent/subagent-ops.ts` (spawn/resume/wait/sendMessage/prune/list) + `src/subagent/coordinator.ts` + `src/subagent/swarm.ts`. The `_internals()` / `_internalsMut()` boundary (`src/runtime-internals.ts`) is a typed view that replaces the previous `(parent as unknown as { deps: ... })` casts; ops modules consume it, no other callers should.

The next refactor (backlog item #14) splits `AgentRuntime` into composed services (SubagentService / QueueService / PersistenceBridge / AbortCoordinator / HookBridge) and retires the `_internals()` escape hatch. Multi-session work; not started.

## Graph + state channels

`src/state.ts` defines the `CodingAgentState` channels consumed by the StateGraph nodes under `src/nodes/*.ts`. Swarm-native invariants (`agent_role`, `agent_id`, `parent_agent_id`) have carried since S01 — not retrofits. Any new channel or node lands as part of the vertical slice that introduces it; no "wire it up next pass" debt.

## Cross-reference

- Per-slice PRPs: `clean-room/parity/` (gitignored).
- ADRs: `docs/adr/`.
- Optimizer loop: `docs/prompts/oni-coding-agent-v0.2-optimizer.md` + `-log.md`.
- Parity roadmap: `clean-room/parity/PARITY_GAPS.md`.
