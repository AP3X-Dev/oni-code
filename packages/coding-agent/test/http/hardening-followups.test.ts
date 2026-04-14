/**
 * Follow-up regressions from the v0.2-http-hardening review:
 *   1. Storage-health fan-out must not leak per-session metadata across
 *      tenants when no `session_id` is attached to the event.
 *   2. POST /v1/task must claim ownership before the runtime factory
 *      runs, so a losing-side race does not orphan an idle runtime.
 *   3. Pool eviction / release must drain SSE + WS connections.
 */

import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createHttpServer,
  type ApiKeySpec,
  type HttpServerHandle,
  type HttpServerPromptingRuntime,
} from "../../src/http/server.js";
import { SessionPool, type PooledEvent } from "../../src/http/session-pool.js";
import { SessionStore } from "../../src/session-store.js";
import { DefaultStorageHealth } from "../../src/http/storage-health.js";
import { InProcessConnectionRegistry } from "../../src/http/connection-registry.js";

class FakeRuntime implements HttpServerPromptingRuntime {
  destroyed = false;
  isInFlight = false;
  constructor(_onEvent: (e: PooledEvent) => void) { void _onEvent; }
  async prompt(_: { text: string }): Promise<void> {}
  followUpMsg(_: string): void {}
  abort(): void {}
  async destroy(): Promise<void> { this.destroyed = true; }
}

class CountingRuntimeFactory {
  count = 0;
  async build(_args: { session_id: string; onEvent: (e: PooledEvent) => void }): Promise<FakeRuntime> {
    this.count += 1;
    return new FakeRuntime(_args.onEvent);
  }
}

const handles: HttpServerHandle[] = [];
const tmpDirs: string[] = [];
afterEach(async () => {
  for (const h of handles.splice(0)) await h.stop();
  for (const d of tmpDirs.splice(0)) {
    try { rmSync(d, { recursive: true, force: true }); } catch { /* */ }
  }
});

function makeTempDbPath(): string {
  const dir = mkdtempSync(join(tmpdir(), "hardening-followup-"));
  tmpDirs.push(dir);
  return join(dir, "session.sqlite");
}

// ---------------------------------------------------------------- storage fan-out

describe("storage-health fan-out — per-tenant isolation", () => {
  it("session-scoped event reaches only that session's subscribers", async () => {
    const health = new DefaultStorageHealth({ debounceMs: 10_000 });
    const pool = new SessionPool<FakeRuntime>();
    const h = createHttpServer<FakeRuntime>({
      pool,
      apiKeys: ["k1"],
      storageHealth: health,
      runtimeFactory: async ({ onEvent }) => new FakeRuntime(onEvent),
    });
    handles.push(h);
    const { port, host } = await h.start();
    const base = `http://${host}:${port}`;

    // Two sessions.
    await fetch(`${base}/v1/task`, {
      method: "POST",
      headers: { "x-api-key": "k1", "content-type": "application/json" },
      body: JSON.stringify({ text: "x", session_id: "sess-A" }),
    });
    await fetch(`${base}/v1/task`, {
      method: "POST",
      headers: { "x-api-key": "k1", "content-type": "application/json" },
      body: JSON.stringify({ text: "x", session_id: "sess-B" }),
    });

    // Session-scoped failure for sess-A only.
    health.record_failure(
      "session_store.append_entry",
      new Error("disk full on A"),
      { session_id: "sess-A", agent_id: "root-A" },
    );

    const bufA = pool.bufferedEvents("sess-A").map((e) => e.type);
    const bufB = pool.bufferedEvents("sess-B").map((e) => e.type);
    expect(bufA).toContain("storage_degraded");
    expect(bufB).not.toContain("storage_degraded");

    // agent_id should still be present on the same-tenant event.
    const frameA = pool.bufferedEvents("sess-A").find((e) => e.type === "storage_degraded");
    expect((frameA as { agent_id?: string }).agent_id).toBe("root-A");
  });

  it("session-less event broadcasts with agent_id stripped", async () => {
    const health = new DefaultStorageHealth({ debounceMs: 10_000 });
    const pool = new SessionPool<FakeRuntime>();
    const h = createHttpServer<FakeRuntime>({
      pool,
      apiKeys: ["k1"],
      storageHealth: health,
      runtimeFactory: async ({ onEvent }) => new FakeRuntime(onEvent),
    });
    handles.push(h);
    const { port, host } = await h.start();
    const base = `http://${host}:${port}`;

    await fetch(`${base}/v1/task`, {
      method: "POST",
      headers: { "x-api-key": "k1", "content-type": "application/json" },
      body: JSON.stringify({ text: "x", session_id: "sess-A" }),
    });
    await fetch(`${base}/v1/task`, {
      method: "POST",
      headers: { "x-api-key": "k1", "content-type": "application/json" },
      body: JSON.stringify({ text: "x", session_id: "sess-B" }),
    });

    // Session-less failure, but with an agent_id in the context.
    health.record_failure(
      "background.maintenance",
      new Error("boot write failed"),
      { agent_id: "root-global" },
    );

    const frameA = pool.bufferedEvents("sess-A").find((e) => e.type === "storage_degraded");
    const frameB = pool.bufferedEvents("sess-B").find((e) => e.type === "storage_degraded");
    expect(frameA).toBeDefined();
    expect(frameB).toBeDefined();
    // agent_id must be stripped on broadcast.
    expect((frameA as { agent_id?: string }).agent_id).toBeUndefined();
    expect((frameB as { agent_id?: string }).agent_id).toBeUndefined();
  });
});

// ---------------------------------------------------------------- claim-first

describe("POST /v1/task claims before acquire", () => {
  it("losing-side race does not construct an idle runtime", async () => {
    const dbPath = makeTempDbPath();
    const storeA = new SessionStore(dbPath);
    const storeB = new SessionStore(dbPath);

    const keyA: ApiKeySpec = { key: "key-A", scope: "own" };
    const keyB: ApiKeySpec = { key: "key-B", scope: "own" };

    const factoryB = new CountingRuntimeFactory();
    const poolA = new SessionPool<FakeRuntime>();
    const poolB = new SessionPool<FakeRuntime>();
    const hA = createHttpServer<FakeRuntime>({
      pool: poolA,
      apiKeys: [keyA, keyB],
      ownershipStore: storeA.ownershipStore(),
      runtimeFactory: async ({ onEvent }) => new FakeRuntime(onEvent),
    });
    const hB = createHttpServer<FakeRuntime>({
      pool: poolB,
      apiKeys: [keyA, keyB],
      ownershipStore: storeB.ownershipStore(),
      runtimeFactory: ({ onEvent, session_id }) => factoryB.build({ session_id, onEvent }),
    });
    handles.push(hA, hB);
    const { port: pA, host: hAhost } = await hA.start();
    const { port: pB, host: hBhost } = await hB.start();

    // A wins the claim on instance A.
    const r1 = await fetch(`http://${hAhost}:${pA}/v1/task`, {
      method: "POST",
      headers: { "x-api-key": keyA.key, "content-type": "application/json" },
      body: JSON.stringify({ session_id: "sess-race", text: "go" }),
    });
    expect(r1.status).toBe(202);

    // B tries on instance B, loses the ownership race.
    const r2 = await fetch(`http://${hBhost}:${pB}/v1/task`, {
      method: "POST",
      headers: { "x-api-key": keyB.key, "content-type": "application/json" },
      body: JSON.stringify({ session_id: "sess-race", text: "hijack" }),
    });
    expect(r2.status).toBe(403);

    // Critical assertion: instance B's factory was NEVER invoked.
    // Before the fix, `acquire` ran first and built an idle runtime
    // before `claim` rejected with 403.
    expect(factoryB.count).toBe(0);
    expect(poolB.listIds()).not.toContain("sess-race");

    storeA.close();
    storeB.close();
  });
});

// ---------------------------------------------------------------- eviction drain

describe("pool eviction drains SSE + WS connections", () => {
  it("explicit release() drains the registered connections", async () => {
    const registry = new InProcessConnectionRegistry();
    const pool = new SessionPool<FakeRuntime>();
    const h = createHttpServer<FakeRuntime>({
      pool,
      apiKeys: ["k1"],
      connectionRegistry: registry,
      runtimeFactory: async ({ onEvent }) => new FakeRuntime(onEvent),
    });
    handles.push(h);
    const { port, host } = await h.start();
    const base = `http://${host}:${port}`;

    // Create session.
    await fetch(`${base}/v1/task`, {
      method: "POST",
      headers: { "x-api-key": "k1", "content-type": "application/json" },
      body: JSON.stringify({ text: "x", session_id: "sess-evict" }),
    });

    // Open SSE (aborted client-side so the fetch completes on close).
    const ctrl = new AbortController();
    const esPromise = fetch(`${base}/v1/session/sess-evict/events`, {
      headers: { "x-api-key": "k1" },
      signal: ctrl.signal,
    });
    await new Promise((r) => setTimeout(r, 100));
    expect(registry.sse_count("sess-evict")).toBe(1);

    // Release the session — this must also drain the registry.
    await pool.release("sess-evict");
    expect(registry.sse_count("sess-evict")).toBe(0);

    ctrl.abort();
    await esPromise.catch(() => { /* */ });
  });

  it("LRU eviction under capacity pressure drains evicted session", async () => {
    // Capacity 2. Three sessions — the oldest idle one evicts.
    const registry = new InProcessConnectionRegistry();
    const pool = new SessionPool<FakeRuntime>({ capacity: 2 });
    const h = createHttpServer<FakeRuntime>({
      pool,
      apiKeys: ["k1"],
      connectionRegistry: registry,
      runtimeFactory: async ({ onEvent }) => new FakeRuntime(onEvent),
    });
    handles.push(h);
    const { port, host } = await h.start();
    const base = `http://${host}:${port}`;

    await fetch(`${base}/v1/task`, {
      method: "POST",
      headers: { "x-api-key": "k1", "content-type": "application/json" },
      body: JSON.stringify({ text: "x", session_id: "sess-1" }),
    });
    await fetch(`${base}/v1/task`, {
      method: "POST",
      headers: { "x-api-key": "k1", "content-type": "application/json" },
      body: JSON.stringify({ text: "x", session_id: "sess-2" }),
    });

    // Open SSE on sess-1.
    const ctrl = new AbortController();
    const esPromise = fetch(`${base}/v1/session/sess-1/events`, {
      headers: { "x-api-key": "k1" },
      signal: ctrl.signal,
    });
    await new Promise((r) => setTimeout(r, 100));
    expect(registry.sse_count("sess-1")).toBe(1);

    // Touch sess-2 so sess-1 becomes oldest-idle.
    // Then open sess-3 — capacity pressure forces LRU eviction of sess-1.
    pool.get("sess-2");
    await fetch(`${base}/v1/task`, {
      method: "POST",
      headers: { "x-api-key": "k1", "content-type": "application/json" },
      body: JSON.stringify({ text: "x", session_id: "sess-3" }),
    });

    // sess-1's SSE count should now be 0 — registry drained on evict.
    expect(registry.sse_count("sess-1")).toBe(0);

    ctrl.abort();
    await esPromise.catch(() => { /* */ });
  });
});
