/**
 * session_id validation at POST /v1/task.
 *
 * Today's server accepted any non-empty `session_id` from the caller,
 * but downstream routes only match `[A-Za-z0-9_-]+`. A malformed id
 * could create a session that no follow-up request could ever address.
 * It was also a latent DoS vector (unbounded length on the ownership
 * table). Rejection with 400 at create time closes both.
 */

import { afterEach, describe, expect, it } from "vitest";
import {
  createHttpServer,
  type HttpServerHandle,
  type HttpServerPromptingRuntime,
} from "../../src/http/server.js";
import { SessionPool, type PooledEvent } from "../../src/http/session-pool.js";

class FakeRuntime implements HttpServerPromptingRuntime {
  destroyed = false;
  isInFlight = false;
  constructor(_onEvent: (e: PooledEvent) => void) { void _onEvent; }
  async prompt(_: { text: string }): Promise<void> {}
  followUpMsg(_: string): void {}
  abort(): void {}
  async destroy(): Promise<void> { this.destroyed = true; }
}

let handle: HttpServerHandle | null = null;
afterEach(async () => {
  if (handle) { await handle.stop(); handle = null; }
});

async function boot(): Promise<string> {
  const pool = new SessionPool<FakeRuntime>();
  const h = createHttpServer<FakeRuntime>({
    pool,
    apiKeys: ["k1"],
    runtimeFactory: async ({ onEvent }) => new FakeRuntime(onEvent),
  });
  handle = h;
  const { port, host } = await h.start();
  return `http://${host}:${port}`;
}

async function postTask(base: string, session_id: string | undefined): Promise<Response> {
  const body: Record<string, unknown> = { text: "go" };
  if (session_id !== undefined) body.session_id = session_id;
  return fetch(`${base}/v1/task`, {
    method: "POST",
    headers: { "x-api-key": "k1", "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

describe("session_id validation", () => {
  it("rejects whitespace-only session_id with 400", async () => {
    const base = await boot();
    const r = await postTask(base, "   ");
    expect(r.status).toBe(400);
    const body = await r.json();
    expect(body.error).toBe("invalid_session_id");
  });

  it("rejects session_id containing a path separator", async () => {
    const base = await boot();
    const r = await postTask(base, "../secrets");
    expect(r.status).toBe(400);
  });

  it("rejects session_id containing unicode", async () => {
    const base = await boot();
    const r = await postTask(base, "sess-日本");
    expect(r.status).toBe(400);
  });

  it("rejects session_id containing a null byte", async () => {
    const base = await boot();
    const r = await postTask(base, "sess\u0000injection");
    expect(r.status).toBe(400);
  });

  it("rejects session_id longer than 128 chars", async () => {
    const base = await boot();
    const r = await postTask(base, "a".repeat(129));
    expect(r.status).toBe(400);
  });

  it("accepts a valid caller-provided id", async () => {
    const base = await boot();
    const r = await postTask(base, "abc_123-xyz");
    expect(r.status).toBe(202);
  });

  it("auto-mints a server id when session_id is omitted", async () => {
    const base = await boot();
    const r = await postTask(base, undefined);
    expect(r.status).toBe(202);
    const body = await r.json();
    expect(body.session_id).toMatch(/^sess-[0-9a-f-]+$/);
  });
});
