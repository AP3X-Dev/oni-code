# S20-minimal — HTTP Server (Plan)

One commit per task.

## T1 — docs

Spec + plan in `docs/superpowers/`. PRP at
`clean-room/parity/s20-prp.md` (gitignored).

## T2 — SessionPool (TDD)

- `src/http/session-pool.ts` — `SessionPool` class:
  `acquire(id, factory)`, `get(id)`, `release(id)`, `close()`,
  `listIds()`, `size()`.
- LRU eviction via an insertion-order `Map`; re-insert on touch.
- Each entry owns an event buffer (last N events, default 256) and
  subscriber callbacks; `emit(id, event)` fans out.
- Tests: `test/http/session-pool.test.ts` —
  - `acquire` constructs via factory once; second `acquire` reuses.
  - LRU eviction destroys the oldest idle runtime on overflow.
  - In-flight sessions are skipped for eviction.
  - Emit fans out to all subscribers + appends to the buffer.
  - Replay-on-subscribe returns the buffered tail then live events.

## T3 — HTTP routes + auth (TDD)

- `src/http/server.ts` — `createHttpServer({ pool, apiKeys,
  runtimeFactory, maxBodyBytes })`.
- Auth middleware, JSON body reader, route table, 4xx/5xx taxonomy.
- Tests: `test/http/server.test.ts` — assert each status code path
  (200/202/400/401/404/413/503).

## T4 — SSE stream (TDD)

- Extend `src/http/server.ts` — SSE writer. Write headers, replay
  buffer, register subscriber, flush on emit, handle disconnect.
- Tests: extend `test/http/server.test.ts` with SSE scenarios.

## T5 — live-path integration

- `test/integration/slice-20-http.test.ts` — boots a real HTTP
  server on port 0, real `AgentRuntime` built via factory, fetch
  client drives the surface.
- N=4 scenarios:
  1. Prompt → SSE carries `turn_started` + `turn_completed`.
  2. Two concurrent sessions → no cross-talk on streams.
  3. Abort during in-flight prompt → final `aborted` frame.
  4. Missing API key → 401 JSON body.

## T6 — full suite + closure

- `npm test`. Advisor log + summary + NOTES closure.

## T7 — merge

`git merge --no-ff feat/parity-v0.2-s20-http-server` into umbrella.
Delete slice branch.
