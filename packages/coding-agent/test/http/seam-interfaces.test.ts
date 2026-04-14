/**
 * Seam interfaces — `RateLimitStore` and `ConnectionRegistry` can be
 * injected into `createHttpServer`. Proves the seams work without
 * requiring a v0.3 distributed backend — counting fakes stand in for
 * Redis / NATS impls.
 */

import { afterEach, describe, expect, it } from "vitest";
import type { ServerResponse } from "node:http";
import {
  createHttpServer,
  type ApiKeySpec,
  type HttpServerHandle,
  type HttpServerPromptingRuntime,
} from "../../src/http/server.js";
import { SessionPool, type PooledEvent } from "../../src/http/session-pool.js";
import type { RateLimitStore, BucketSnapshot } from "../../src/http/rate-limit-store.js";
import type { ConnectionRegistry } from "../../src/http/connection-registry.js";
import type { WsConnection } from "../../src/http/websocket.js";

class FakeRuntime implements HttpServerPromptingRuntime {
  destroyed = false;
  isInFlight = false;
  constructor(_onEvent: (e: PooledEvent) => void) { void _onEvent; }
  async prompt(_: { text: string }): Promise<void> {}
  followUpMsg(_: string): void {}
  abort(): void {}
  async destroy(): Promise<void> { this.destroyed = true; }
}

class CountingRateLimitStore implements RateLimitStore {
  consume_calls: string[] = [];
  allow = true;
  try_consume(api_key: string): boolean {
    this.consume_calls.push(api_key);
    return this.allow;
  }
  snapshot(_: string): BucketSnapshot | null { return null; }
}

class CountingConnectionRegistry implements ConnectionRegistry {
  sse_registrations: string[] = [];
  ws_registrations: string[] = [];
  private readonly sseRefs = new Map<string, Set<ServerResponse>>();
  register_sse(session_id: string, res: ServerResponse): () => void {
    this.sse_registrations.push(session_id);
    let set = this.sseRefs.get(session_id);
    if (!set) { set = new Set(); this.sseRefs.set(session_id, set); }
    set.add(res);
    return () => { set!.delete(res); };
  }
  register_ws(session_id: string, _conn: WsConnection): () => void {
    this.ws_registrations.push(session_id);
    return () => { /* */ };
  }
  close_all(session_id: string): void {
    const set = this.sseRefs.get(session_id);
    if (!set) return;
    for (const r of set) { try { r.end(); } catch { /* */ } }
    set.clear();
    this.sseRefs.delete(session_id);
  }
  close_all_sessions(): void {
    for (const id of Array.from(this.sseRefs.keys())) this.close_all(id);
  }
  sse_count(session_id: string): number { return this.sseRefs.get(session_id)?.size ?? 0; }
  ws_count(_: string): number { return 0; }
}

let handle: HttpServerHandle | null = null;
afterEach(async () => {
  if (handle) { await handle.stop(); handle = null; }
});

describe("seam interfaces", () => {
  it("injected RateLimitStore is consulted once per authenticated request", async () => {
    const rateLimitStore = new CountingRateLimitStore();
    const pool = new SessionPool<FakeRuntime>();
    const h = createHttpServer<FakeRuntime>({
      pool,
      apiKeys: ["k1"],
      rateLimitStore,
      runtimeFactory: async ({ onEvent }) => new FakeRuntime(onEvent),
    });
    handle = h;
    const { port, host } = await h.start();
    const base = `http://${host}:${port}`;

    await fetch(`${base}/v1/task`, {
      method: "POST",
      headers: { "x-api-key": "k1", "content-type": "application/json" },
      body: JSON.stringify({ text: "x" }),
    });
    expect(rateLimitStore.consume_calls).toEqual(["k1"]);
  });

  it("injected RateLimitStore returning false yields 429", async () => {
    const rateLimitStore = new CountingRateLimitStore();
    rateLimitStore.allow = false;
    const pool = new SessionPool<FakeRuntime>();
    const h = createHttpServer<FakeRuntime>({
      pool,
      apiKeys: ["k1"],
      rateLimitStore,
      runtimeFactory: async ({ onEvent }) => new FakeRuntime(onEvent),
    });
    handle = h;
    const { port, host } = await h.start();
    const r = await fetch(`http://${host}:${port}/v1/task`, {
      method: "POST",
      headers: { "x-api-key": "k1", "content-type": "application/json" },
      body: JSON.stringify({ text: "x" }),
    });
    expect(r.status).toBe(429);
  });

  it("injected ConnectionRegistry receives SSE registrations", async () => {
    const registry = new CountingConnectionRegistry();
    const pool = new SessionPool<FakeRuntime>();
    const h = createHttpServer<FakeRuntime>({
      pool,
      apiKeys: ["k1"],
      connectionRegistry: registry,
      runtimeFactory: async ({ onEvent }) => new FakeRuntime(onEvent),
    });
    handle = h;
    const { port, host } = await h.start();
    const base = `http://${host}:${port}`;

    await fetch(`${base}/v1/task`, {
      method: "POST",
      headers: { "x-api-key": "k1", "content-type": "application/json" },
      body: JSON.stringify({ text: "x", session_id: "sess-seam" }),
    });
    // Open SSE with an AbortController so the client doesn't hold the
    // stream open past the assertion.
    const ctrl = new AbortController();
    const esPromise = fetch(`${base}/v1/session/sess-seam/events`, {
      headers: { "x-api-key": "k1" },
      signal: ctrl.signal,
    });
    await new Promise((r) => setTimeout(r, 100));
    expect(registry.sse_registrations).toContain("sess-seam");
    ctrl.abort();
    await esPromise.catch(() => { /* abort is expected */ });
  });

  it("default server (no injected stores) works unchanged", async () => {
    const keyed: ApiKeySpec = { key: "k1", rate: { capacity: 2, refillPerSec: 10 } };
    const pool = new SessionPool<FakeRuntime>();
    const h = createHttpServer<FakeRuntime>({
      pool,
      apiKeys: [keyed],
      runtimeFactory: async ({ onEvent }) => new FakeRuntime(onEvent),
    });
    handle = h;
    const { port, host } = await h.start();
    const r1 = await fetch(`http://${host}:${port}/v1/task`, {
      method: "POST",
      headers: { "x-api-key": "k1", "content-type": "application/json" },
      body: JSON.stringify({ text: "x" }),
    });
    expect(r1.status).toBe(202);
  });
});
