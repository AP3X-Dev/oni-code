import { afterEach, describe, expect, it } from "vitest";
import {
  createHttpServer,
  type ApiKeySpec,
  type HttpServerHandle,
  type HttpServerPromptingRuntime,
} from "../../src/http/server.js";
import { SessionPool, type PooledEvent } from "../../src/http/session-pool.js";

/**
 * S20-adjacent hardening — CORS + scoped API keys + per-key rate limits.
 * Builds on server-test shape with a FakeRuntime.
 */

class FakeRuntime implements HttpServerPromptingRuntime {
  destroyed = false;
  isInFlight = false;
  constructor(_onEvent: (e: PooledEvent) => void) {
    void _onEvent;
  }
  async prompt(_: { text: string }): Promise<void> {}
  followUpMsg(_: string): void {}
  abort(): void {}
  async destroy(): Promise<void> {
    this.destroyed = true;
  }
}

let handle: HttpServerHandle | null = null;
afterEach(async () => {
  if (handle) {
    await handle.stop();
    handle = null;
  }
});

async function boot(opts: {
  apiKeys: Array<string | ApiKeySpec>;
  corsOrigins?: string[];
}): Promise<{ base: string; pool: SessionPool<FakeRuntime> }> {
  const pool = new SessionPool<FakeRuntime>();
  const h = createHttpServer<FakeRuntime>({
    pool,
    apiKeys: opts.apiKeys,
    ...(opts.corsOrigins !== undefined ? { corsOrigins: opts.corsOrigins } : {}),
    runtimeFactory: async ({ onEvent }) => new FakeRuntime(onEvent),
  });
  handle = h;
  const { port, host } = await h.start();
  return { base: `http://${host}:${port}`, pool };
}

describe("CORS", () => {
  it("OPTIONS preflight returns 204 + Allow-Origin when origin whitelisted", async () => {
    const { base } = await boot({
      apiKeys: ["k1"],
      corsOrigins: ["https://ui.example"],
    });
    const r = await fetch(`${base}/v1/task`, {
      method: "OPTIONS",
      headers: { origin: "https://ui.example" },
    });
    expect(r.status).toBe(204);
    expect(r.headers.get("access-control-allow-origin")).toBe("https://ui.example");
    expect(r.headers.get("access-control-allow-methods")).toContain("POST");
  });

  it("OPTIONS preflight with wildcard returns Allow-Origin: *", async () => {
    const { base } = await boot({
      apiKeys: ["k1"],
      corsOrigins: ["*"],
    });
    const r = await fetch(`${base}/v1/task`, {
      method: "OPTIONS",
      headers: { origin: "https://anywhere.example" },
    });
    expect(r.status).toBe(204);
    expect(r.headers.get("access-control-allow-origin")).toBe("*");
  });

  it("no CORS headers emitted when corsOrigins omitted", async () => {
    const { base } = await boot({ apiKeys: ["k1"] });
    const r = await fetch(`${base}/v1/task`, {
      method: "OPTIONS",
      headers: { origin: "https://ui.example" },
    });
    // OPTIONS still returns 204 but carries no CORS headers.
    expect(r.status).toBe(204);
    expect(r.headers.get("access-control-allow-origin")).toBeNull();
  });
});

describe("scoped API keys", () => {
  it("'own' key cannot access a session owned by another key", async () => {
    const keyA: ApiKeySpec = { key: "key-A", scope: "own" };
    const keyB: ApiKeySpec = { key: "key-B", scope: "own" };
    const { base } = await boot({ apiKeys: [keyA, keyB] });
    // A creates sess-alpha.
    const r1 = await fetch(`${base}/v1/task`, {
      method: "POST",
      headers: { "x-api-key": keyA.key, "content-type": "application/json" },
      body: JSON.stringify({ session_id: "sess-alpha", text: "go" }),
    });
    expect(r1.status).toBe(202);
    // B tries to message into A's session.
    const r2 = await fetch(`${base}/v1/session/sess-alpha/message`, {
      method: "POST",
      headers: { "x-api-key": keyB.key, "content-type": "application/json" },
      body: JSON.stringify({ text: "hi" }),
    });
    expect(r2.status).toBe(403);
    const body = await r2.json();
    expect(body.error).toBe("forbidden");
  });

  it("'own' key rejected when caller-provided session_id is owned by a different key", async () => {
    const keyA: ApiKeySpec = { key: "key-A", scope: "own" };
    const keyB: ApiKeySpec = { key: "key-B", scope: "own" };
    const { base } = await boot({ apiKeys: [keyA, keyB] });
    // A creates sess-claim.
    await fetch(`${base}/v1/task`, {
      method: "POST",
      headers: { "x-api-key": keyA.key, "content-type": "application/json" },
      body: JSON.stringify({ session_id: "sess-claim", text: "go" }),
    });
    // B tries to claim it.
    const r = await fetch(`${base}/v1/task`, {
      method: "POST",
      headers: { "x-api-key": keyB.key, "content-type": "application/json" },
      body: JSON.stringify({ session_id: "sess-claim", text: "hijack" }),
    });
    expect(r.status).toBe(403);
  });

  it("'all' scope (default) can access any session", async () => {
    const keyAdmin: ApiKeySpec = { key: "admin" }; // defaults to scope: "all"
    const keyUser: ApiKeySpec = { key: "user", scope: "own" };
    const { base } = await boot({ apiKeys: [keyAdmin, keyUser] });
    await fetch(`${base}/v1/task`, {
      method: "POST",
      headers: { "x-api-key": keyUser.key, "content-type": "application/json" },
      body: JSON.stringify({ session_id: "sess-user", text: "go" }),
    });
    // Admin can message into the user's session.
    const r = await fetch(`${base}/v1/session/sess-user/message`, {
      method: "POST",
      headers: { "x-api-key": keyAdmin.key, "content-type": "application/json" },
      body: JSON.stringify({ text: "admin override" }),
    });
    expect(r.status).toBe(202);
  });
});

describe("rate limiting", () => {
  it("per-key bucket returns 429 when exhausted and refills over time", async () => {
    // Capacity 2, refill 10/s (200 ms per token).
    const keyed: ApiKeySpec = {
      key: "limited",
      rate: { capacity: 2, refillPerSec: 10 },
    };
    const { base } = await boot({ apiKeys: [keyed] });
    const doReq = () =>
      fetch(`${base}/v1/task`, {
        method: "POST",
        headers: { "x-api-key": keyed.key, "content-type": "application/json" },
        body: JSON.stringify({ text: "go" }),
      });
    const r1 = await doReq();
    const r2 = await doReq();
    const r3 = await doReq();
    expect(r1.status).toBe(202);
    expect(r2.status).toBe(202);
    expect(r3.status).toBe(429);
    expect(r3.headers.get("retry-after")).toBe("1");
    // Wait long enough for refill (~300ms covers one token).
    await new Promise((r) => setTimeout(r, 350));
    const r4 = await doReq();
    expect(r4.status).toBe(202);
  });

  it("buckets are per-key (other keys unaffected)", async () => {
    const a: ApiKeySpec = { key: "a", rate: { capacity: 1, refillPerSec: 1 } };
    const b: ApiKeySpec = { key: "b", rate: { capacity: 1, refillPerSec: 1 } };
    const { base } = await boot({ apiKeys: [a, b] });
    const doWith = (key: string) =>
      fetch(`${base}/v1/task`, {
        method: "POST",
        headers: { "x-api-key": key, "content-type": "application/json" },
        body: JSON.stringify({ text: "x" }),
      });
    expect((await doWith("a")).status).toBe(202);
    expect((await doWith("a")).status).toBe(429);
    expect((await doWith("b")).status).toBe(202); // b's bucket untouched
  });
});
