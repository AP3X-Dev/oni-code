# S20-minimal — HTTP Server (Spec)

## Motivation

Phase 7 extends parity past Claude Code itself: CC is a CLI; we
expose the same runtime via REST + SSE so UIs, SDKs, and remote
agents can drive sessions. Downloads' `Server + SessionPool` is the
reference; we port the shape with native `node:http` (no new
dependencies).

## Routes

| Method | Path | Purpose |
|--------|------|---------|
| POST | `/v1/task` | Create or reuse a session and start a prompt. |
| POST | `/v1/session/:id/message` | Send a follow-up message to a running session. |
| POST | `/v1/session/:id/abort` | Abort the in-flight turn. |
| GET | `/v1/session/:id/events` | SSE stream of runtime events. |

### POST /v1/task

Request:
```json
{ "session_id"?: string, "text": string, "cwd"?: string }
```

`session_id` optional; when omitted, the server generates a fresh id.
When present, the server reuses (or lazily constructs) the
corresponding runtime in the pool.

Response (202):
```json
{ "session_id": "sess-..." }
```

### POST /v1/session/:id/message

Request: `{ "text": string }`.
Response (202): `{ "session_id": "..." }` or 404 when unknown.

### POST /v1/session/:id/abort

Response (202): `{ "ok": true }` or 404 when unknown.

### GET /v1/session/:id/events

`text/event-stream` response. On subscribe, the server first
replays the session's buffered-tail events (newest at the end), then
streams live. Events are JSON-encoded with `\n\n` terminators per
SSE.

The stream ends when:
- The client disconnects.
- The runtime signals a terminal state (`{ type: "turn_completed" }`
  plus a subsequent idle period, or `{ type: "session_closed" }`).
- The server is shutting down.

## Authentication

All requests must carry `X-Api-Key: <value>` matching one of the
server's configured keys. Missing/mismatched keys yield HTTP 401 with
`{ "error": "unauthorized" }`.

Keys are compared via constant-time equality to mitigate timing
side channels.

## SessionPool semantics

- Capacity: caller-supplied; default 16.
- Eviction: LRU on overflow — the least-recently touched session
  whose runtime is NOT in-flight is evicted; its runtime
  `destroy()`s. If all sessions are in-flight, `POST /v1/task`
  returns 503 `{ "error": "pool_busy" }`.
- Event buffer: each pool entry keeps the last N events (default
  256) for SSE catch-up.
- Eviction is explicit on `pool.close()`.

## Error taxonomy

- 400 — malformed JSON / missing required field.
- 401 — missing or wrong API key.
- 404 — unknown `session_id`.
- 413 — request body exceeds 1 MiB.
- 503 — pool saturated (all entries in-flight).

## Shutdown

`server.stop()`:
1. Stop accepting new connections.
2. Send a final `{ "type": "server_closing" }` SSE frame to every
   open subscriber.
3. Close subscribers.
4. `pool.close()` → destroy every pooled runtime.
5. Resolve the promise when the underlying `http.Server.close()`
   resolves.

## Invariants

1. An event buffer never grows unbounded.
2. Two concurrent sessions never see each other's events on the SSE
   stream.
3. Abort during an SSE subscription terminates the client cleanly,
   with a final `event: aborted` frame before close.
4. API-key check runs before routing — 401 shortcircuits any further
   parse/dispatch work.
