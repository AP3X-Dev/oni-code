# Implementation Plan — HTTP Multi-Instance Foundations

**PRP:** `clean-room/parity/http-hardening-prp.md`
**Branch:** `opt/v0.2-http-hardening` off `opt/coding-agent-v0.2-hardening`
**Baseline tests:** 1367 passing. Target: ~1391.
**Commit convention:** `opt(N):` series, no `Co-Authored-By` trailers.

All paths below are relative to `packages/coding-agent/` unless noted.

---

## Task 1 — SessionOwnershipStore (interface + SQLite impl)

**Files:**
- `src/http/ownership-store.ts` (new)
- `src/session-store.ts` (migration add)

**Steps:**

1. Read `src/session-store.ts` to find the migration runner (look for `runMigrations` or `PRAGMA user_version` flow).
2. Create `src/http/ownership-store.ts`:
   ```ts
   export interface SessionOwnershipStore {
     claim(session_id: string, api_key: string): "claimed" | "already_owned_by_caller" | "owned_by_other";
     get(session_id: string): string | null;
     release(session_id: string): void;
   }

   export class SqliteOwnershipStore implements SessionOwnershipStore {
     constructor(private readonly db: Database);  // better-sqlite3 Database
     // claim uses BEGIN IMMEDIATE transaction; INSERT OR IGNORE then SELECT to resolve.
   }
   ```
3. Add migration to `session-store.ts`: new table
   ```sql
   CREATE TABLE IF NOT EXISTS http_session_ownership (
     session_id TEXT PRIMARY KEY,
     api_key TEXT NOT NULL,
     claimed_at INTEGER NOT NULL
   );
   CREATE INDEX IF NOT EXISTS idx_http_session_ownership_key ON http_session_ownership(api_key);
   ```
4. Expose the SessionStore's underlying `Database` handle (or a scoped accessor) so `SqliteOwnershipStore` can be wired without leaking the whole SessionStore API. Prefer adding a `getOwnershipStore()` factory method on SessionStore.

**Tests:** `test/http/session-ownership-persistence.test.ts` (~6 cases):
- claim then get returns key
- claim by same key twice → `already_owned_by_caller`
- claim by different key → `owned_by_other`
- close + reopen SqliteOwnershipStore on same file → get returns original key (persistence)
- release then reclaim succeeds
- concurrent claims from two SqliteOwnershipStore instances on same DB → only one gets `claimed` (the other `owned_by_other`)

---

## Task 2 — Wire ownership store into HTTP server

**Files:**
- `src/http/server.ts`

**Steps:**

1. `HttpServerOpts` gains `ownershipStore?: SessionOwnershipStore`. Default is injected by the caller from a `SessionStore.getOwnershipStore()`.
2. Delete the in-memory `const sessionOwner = new Map<string, string>()` (line 241).
3. Replace the three `sessionOwner.get(...)` / `sessionOwner.set(...)` / `sessionOwner.has(...)` call sites (around lines 308, 324, 354, 470) with `ownershipStore.get(...)` and `ownershipStore.claim(...)`.
4. The POST /v1/task path currently reads `sessionOwner.get(session_id)` *before* the runtime is acquired (scope gate). Keep that order, but switch the subsequent `set` to a `claim(...)` call (which is idempotent for the same key). The claim's return value replaces the `!sessionOwner.has(...)` guard.
5. Ownership is now checked for **all scopes**. The existing `if (matched.scope === "own")` guards still decide whether to deny; `"global"` still skips the deny path but claim still records for audit.

**Tests:** `test/http/session-ownership-cross-instance.test.ts` (~3 cases):
- Two `createHttpServer` instances share the same SqliteOwnershipStore. Key A claims `sess-1` on instance 1. Instance 2 with key B (scope: own) gets 403 on `POST /v1/session/sess-1/message`.
- Same setup: WS upgrade on instance 2 with key B → 403.
- Same setup: `POST /v1/task` on instance 2 with key B and caller-provided `session_id: "sess-1"` → 403.

Also: extend `test/http/server-hardening.test.ts` with a restart-hijack regression:
- Create server instance 1 with a temp SQLite file. Key A creates `sess-1`.
- Shut down instance 1. Create a fresh server instance on the same file with the same `keys` config.
- Key B (scope: own) tries `POST /v1/task {text: "...", session_id: "sess-1"}` → expect 403 `session_scope`.
- Before this change, the new in-memory Map would have been empty and key B's claim would have succeeded — that's the bug.

---

## Task 3 — session_id validation at create

**Files:**
- `src/http/server.ts`

**Steps:**

1. Export a regex constant `const SESSION_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;` at the top of `server.ts` (near `TASK_RE`).
2. In `POST /v1/task` handler (line 299), after parsing body: if caller-provided `session_id` is non-empty and fails `SESSION_ID_RE.test(...)`, respond `400 {error: "invalid_session_id"}` and return.
3. Server-minted ids (`sess-${randomUUID()}`) are valid; no change.

**Tests:** `test/http/session-id-validation.test.ts` (~5 cases):
- Invalid ids rejected with 400: empty-string (falls through to auto-mint — special case, keep), whitespace-only `"   "`, contains `/` (`"../secrets"`), contains null byte, >128 chars.
- Valid id `"abc_123-xyz"` passes.
- Auto-minted id passes.

Actually — empty string today falls through to auto-mint. That's intentional. Only *non-empty* invalid ids are rejected. Update test accordingly (5 rejection cases: whitespace-only, `/`, unicode like `"日本"`, null byte, >128 chars).

---

## Task 4 — StorageHealth signal

**Files:**
- `src/http/storage-health.ts` (new)
- `src/types.ts` (extend `settings.http`)
- `src/defaults.ts` (default)

**Steps:**

1. `src/http/storage-health.ts`:
   ```ts
   export interface StorageHealthEvent {
     type: "storage_degraded" | "storage_recovered";
     source: string;
     error_message?: string;
     at: number;
   }

   export interface StorageHealth {
     record_failure(source: string, error: Error, context?: { agent_id?: string }): void;
     record_recovery(source: string, context?: { agent_id?: string }): void;
     subscribe(cb: (e: StorageHealthEvent) => void): () => void;
   }

   export class DefaultStorageHealth implements StorageHealth { ... }
   export const NO_OP_STORAGE_HEALTH: StorageHealth = { ... };
   ```
2. Debounce: per `source`, emit `storage_degraded` at most once per `debounce_ms` window. Track `last_emitted_at[source]`. Next successful `record_recovery` resets and emits `storage_recovered`.
3. Extend `settings.http` with `storage_degraded_debounce_ms: number` (default `10_000`). `types.ts` + `defaults.ts`.

**Tests:** `test/http/storage-degraded.test.ts` (~6 cases):
- `record_failure` once → subscriber receives `storage_degraded` with correct source/message/at.
- `record_failure` 10 times within debounce window → subscriber receives exactly ONE event.
- `record_failure` at t=0, then t=10001ms → subscriber receives TWO events.
- `record_recovery` after failure → subscriber receives `storage_recovered`.
- Different sources don't share debounce windows.
- Subscriber unsubscribe stops delivery.

---

## Task 5 — Wire StorageHealth into runtime best-effort catches

**Files:**
- `src/runtime.ts`
- `src/nodes/llm-call.ts`
- `src/nodes/tool-executor.ts`
- `src/setup/agent-stack.ts`
- `src/http/server.ts` (construct + emit bridge)
- `src/http/session-pool.ts` (pass-through — likely no change)

**Steps:**

1. `AgentRuntime` gets optional `storageHealth?: StorageHealth` in its deps. Default to `NO_OP_STORAGE_HEALTH`.
2. For each `/* best-effort */` catch in these files that wraps a SessionStore write, add immediately before the comment:
   ```ts
   } catch (e) {
     this.deps.storageHealth?.record_failure(
       "session_store.append_entry",
       e as Error,
       { agent_id: this.agent_id },
     );
     /* best-effort */
   }
   ```
3. Sources to tag (distinct per call site so subscribers can discriminate):
   - `session_store.append_entry` — most `appendEntry` catches in `runtime.ts:629-642`, `runtime.ts:680-701`, etc.
   - `session_store.queue_snapshot` — `runtime.ts:990-1010` (queue append)
   - `session_store.assistant_message` — `nodes/llm-call.ts` assistant persistence
   - `session_store.tool_result` — `nodes/tool-executor.ts`
   - `session_store.permission_audit` — permission audit write in tool-executor
   - `hooks.run` — hook engine catches (optional — low value, consider skipping)
4. Add a matching `record_recovery` call on the *next* successful operation for the same source. A simple pattern: `try { doWrite(); this.storageHealth.record_recovery(src); } catch (e) { this.storageHealth.record_failure(src, e); }`. Only emits when there was a prior failure (the StorageHealth impl tracks this).
5. `src/setup/agent-stack.ts` — add `storageHealth: StorageHealth` to the stack. When `createHttpServer` constructs runtimes via the factory, pass a shared instance so all runtimes emit to the same stream.
6. `src/http/server.ts` — after `StorageHealth` is constructed, subscribe to its events and route them through the `pool.emit(session_id, event)` channel. Since events aren't scoped to a session_id, emit them to *all* active sessions (or introduce a `pool.broadcast(event)` method). The cleanest pattern is: `storageHealth.subscribe((e) => { for (const sid of pool.activeSessionIds()) pool.emit(sid, e); })`.
7. Verify `src/http/session-pool.ts` doesn't type-narrow the event payload in a way that rejects the new `storage_degraded` / `storage_recovered` shapes. If it does, widen the event type.

---

## Task 6 — RateLimitStore and ConnectionRegistry seams

**Files:**
- `src/http/rate-limit-store.ts` (new)
- `src/http/connection-registry.ts` (new)
- `src/http/server.ts`

**Steps:**

1. `src/http/rate-limit-store.ts`:
   ```ts
   export interface RateLimitStore {
     try_consume(api_key: string): boolean;
     snapshot(api_key: string): { tokens: number; capacity: number } | null;
   }
   export class InProcessRateLimitStore implements RateLimitStore { ... }
   ```
   Move the `buckets: Map<string, TokenBucket>` + `tryConsume(bucket)` logic from `server.ts` into `InProcessRateLimitStore`. Behavior-identical. The key configuration (`opts.apiKeys[].rate`) is passed into the constructor.

2. `src/http/connection-registry.ts`:
   ```ts
   export interface ConnectionRegistry {
     register_sse(session_id: string, res: ServerResponse): () => void;
     register_ws(session_id: string, conn: WsConnection): () => void;
     broadcast(session_id: string, event: unknown): void;  // may no-op for in-process (pool handles it)
     close_all(session_id: string): void;
   }
   export class InProcessConnectionRegistry implements ConnectionRegistry { ... }
   ```
   Absorb the `sseResponses: Set<ServerResponse>` and `wsConnections: Set<WsConnection>` sets from `server.ts`. `broadcast` and `close_all` are forward-looking hooks; in-process impl may no-op `broadcast` (pool emits are fine) and iterate the sets for `close_all`.

3. `HttpServerOpts` gains `rateLimitStore?: RateLimitStore` and `connectionRegistry?: ConnectionRegistry`. Defaults build in-process impls.

4. `server.ts` — delete the `buckets` Map, `sseResponses` Set, `wsConnections` Set. Call the injected stores. No behavior change vs. today for default wiring.

**Tests:** `test/http/seam-interfaces.test.ts` (~4 cases):
- Counting `RateLimitStore` records `try_consume` call count = authenticated request count.
- Counting `ConnectionRegistry` records `register_sse` + `register_ws` call counts.
- `RateLimitStore.try_consume` returns false → server responds 429.
- Default server with no injected stores still works identically to today.

---

## Task 7 — Re-exports from package entry

**Files:**
- `src/index.ts` (re-exports)

**Steps:**

Re-export interfaces only (not the in-process impls — those are wiring details):
```ts
export type { SessionOwnershipStore } from "./http/ownership-store.js";
export type { RateLimitStore } from "./http/rate-limit-store.js";
export type { ConnectionRegistry } from "./http/connection-registry.js";
export type { StorageHealth, StorageHealthEvent } from "./http/storage-health.js";
```

---

## Task 8 — docs/ARCHITECTURE.md status update

**Files:**
- `docs/ARCHITECTURE.md`

**Steps:**

In the "HTTP transport: single-process ownership" section, add a "Status" column to the table:

| Concern | Owner | Where to find it | Status |
|---|---|---|---|
| Session ownership | `SessionOwnershipStore` | `src/http/ownership-store.ts` | v0.3-ready seam; SQLite durable by default |
| Rate-limit token buckets | `RateLimitStore` | `src/http/rate-limit-store.ts` | v0.3-ready seam; in-process default |
| SSE + WS fan-out | `ConnectionRegistry` | `src/http/connection-registry.ts` | v0.3-ready seam; in-process default |
| Storage health | `StorageHealth` | `src/http/storage-health.ts` | v0.3-ready seam; always in-process |
| API keys + scopes | boot-time config | `src/http/server.ts` opts | unchanged; shared storage deferred to v0.3 |

Below the table, add one sentence: "As of this slice, four of the five single-process concerns have swap-in seams. A v0.3 deploy plugs in Redis / Postgres / NATS impls without touching `createHttpServer`."

---

## Task 9 — Optimizer log backlog updates

**Files:**
- `docs/prompts/oni-coding-agent-v0.2-optimizer-log.md`

**Steps:**

Add two backlog items for the findings NOT closed in this slice:
- `#4 SessionStore O(N) hot-path scans` — reference finding, propose ADR + indexed turn-tool view.
- `#6 runtime.ts / tools/index.ts / types.ts split` — reference finding, note ADR-0007 already defers it and propose scheduling a landscape slice.

Format match existing backlog entries in that file.

---

## Task 10 — Quality gates

Run in sequence; must all be green before Phase 4:

```bash
cd packages/coding-agent && npm run typecheck && npm run build && npm test && npm run lint
```

Expected: 1367 → ~1391 passing. 0 lint errors/warnings. 0 type errors.

---

## Commit Plan

Split into logical `opt(N):` commits — no single monster commit. Suggested split (implementer may deviate if a cleaner split emerges):

- `opt(24): #1 persist HTTP session ownership in SQLite` — Task 1 + Task 2 + restart/cross-instance tests
- `opt(25): #2 validate session_id at POST /v1/task` — Task 3
- `opt(26): #5 storage-degraded observability signal` — Task 4 + Task 5
- `opt(27): #3-partial rate-limit + connection-registry seams` — Task 6 + Task 7
- `opt(28): #1,2,3,5 ARCH docs + optimizer-log backlog` — Task 8 + Task 9

No `Co-Authored-By`. No `--no-verify`. No force-push.

---

## Branch Completion

PR base: `opt/coding-agent-v0.2-hardening` (the long-lived hardening branch).
PR title: `opt: HTTP multi-instance foundations (#1 #2 #3 #5)`
PR body: reference PRP, list closed audit findings, show test delta.

---

## Deviations Protocol

If during implementation the task order or seam surface diverges from this plan:
1. Log the deviation inline in the PR body under a "Deviations" section.
2. If the deviation touches a PRP success criterion, stop and escalate to advisor (in autonomous mode, re-read PRP and decide based on PRP intent).
3. If the deviation is purely implementation detail (e.g., constructor signature shape), proceed; note in deviation log.
