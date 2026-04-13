import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  createHttpServer,
  type HttpServerHandle,
  type HttpServerPromptingRuntime,
} from "../../src/http/server.js";
import { SessionPool, type PooledEvent } from "../../src/http/session-pool.js";

/**
 * S20 — unit tests over the HTTP route + auth surface. Uses a fake
 * runtime so behavior is fully deterministic; integration tests exercise
 * the real AgentRuntime path.
 */

class FakeRuntime implements HttpServerPromptingRuntime {
  destroyed = false;
  isInFlight = false;
  abortedCount = 0;
  prompts: string[] = [];
  follows: string[] = [];
  private onEvent: (e: PooledEvent) => void;
  constructor(onEvent: (e: PooledEvent) => void) {
    this.onEvent = onEvent;
  }
  async prompt(args: { text: string }): Promise<void> {
    this.isInFlight = true;
    this.prompts.push(args.text);
    this.onEvent({ type: "turn_started", text: args.text });
    await new Promise((r) => setTimeout(r, 20));
    this.onEvent({ type: "turn_completed" });
    this.isInFlight = false;
  }
  followUpMsg(text: string): void {
    this.follows.push(text);
  }
  abort(): void {
    this.abortedCount++;
  }
  async destroy(): Promise<void> {
    this.destroyed = true;
  }
}

const API_KEY = "test-key-abc";
const ALT_API_KEY = "other-key-xyz";

let pool: SessionPool<FakeRuntime>;
let handle: HttpServerHandle;
let base: string;

async function boot() {
  pool = new SessionPool<FakeRuntime>({ capacity: 4 });
  handle = createHttpServer<FakeRuntime>({
    pool,
    apiKeys: [API_KEY, ALT_API_KEY],
    runtimeFactory: async ({ onEvent }) => new FakeRuntime(onEvent),
  });
  const { port, host } = await handle.start();
  base = `http://${host}:${port}`;
}

beforeEach(boot);
afterEach(async () => {
  await handle.stop();
});

async function req(
  path: string,
  init: RequestInit & { apiKey?: string | null } = {},
): Promise<Response> {
  const headers = new Headers(init.headers);
  if (init.apiKey === null) {
    // explicit omit
  } else {
    headers.set("x-api-key", init.apiKey ?? API_KEY);
  }
  if (init.body && !headers.has("content-type")) {
    headers.set("content-type", "application/json");
  }
  return fetch(`${base}${path}`, { ...init, headers });
}

describe("HTTP server — auth + routing", () => {
  it("401 when API key missing", async () => {
    const r = await req("/v1/task", {
      method: "POST",
      body: JSON.stringify({ text: "go" }),
      apiKey: null,
    });
    expect(r.status).toBe(401);
    const body = await r.json();
    expect(body.error).toBe("unauthorized");
  });

  it("401 when API key wrong", async () => {
    const r = await req("/v1/task", {
      method: "POST",
      body: JSON.stringify({ text: "go" }),
      apiKey: "nope",
    });
    expect(r.status).toBe(401);
  });

  it("202 on POST /v1/task with valid key + body", async () => {
    const r = await req("/v1/task", {
      method: "POST",
      body: JSON.stringify({ text: "hello" }),
    });
    expect(r.status).toBe(202);
    const body = await r.json();
    expect(typeof body.session_id).toBe("string");
    // Runtime was constructed and prompted.
    const runtime = pool.get(body.session_id)!;
    expect(runtime.prompts).toEqual(["hello"]);
  });

  it("400 on malformed body", async () => {
    const r = await req("/v1/task", {
      method: "POST",
      body: "not-json",
    });
    expect(r.status).toBe(400);
  });

  it("400 when 'text' is missing", async () => {
    const r = await req("/v1/task", {
      method: "POST",
      body: JSON.stringify({}),
    });
    expect(r.status).toBe(400);
  });

  it("404 on unknown route", async () => {
    const r = await req("/v1/does-not-exist", { method: "GET" });
    expect(r.status).toBe(404);
  });

  it("404 on session action against unknown session_id", async () => {
    const r = await req("/v1/session/no-such/abort", { method: "POST" });
    expect(r.status).toBe(404);
  });

  it("413 when request body exceeds limit", async () => {
    const big = "x".repeat(1024 * 1024 + 1024);
    const r = await req("/v1/task", {
      method: "POST",
      body: JSON.stringify({ text: big }),
    });
    expect(r.status).toBe(413);
  });

  it("session_id can be caller-provided and reused across POSTs", async () => {
    const id = "sess-custom";
    const r1 = await req("/v1/task", {
      method: "POST",
      body: JSON.stringify({ session_id: id, text: "first" }),
    });
    expect(r1.status).toBe(202);
    const r2 = await req(`/v1/session/${id}/message`, {
      method: "POST",
      body: JSON.stringify({ text: "second" }),
    });
    expect(r2.status).toBe(202);
    const runtime = pool.get(id)!;
    expect(runtime.prompts).toEqual(["first"]);
    expect(runtime.follows).toEqual(["second"]);
  });

  it("POST /v1/session/:id/abort calls runtime.abort()", async () => {
    const r1 = await req("/v1/task", {
      method: "POST",
      body: JSON.stringify({ session_id: "sess-abort", text: "go" }),
    });
    expect(r1.status).toBe(202);
    const r2 = await req("/v1/session/sess-abort/abort", { method: "POST" });
    expect(r2.status).toBe(202);
    const runtime = pool.get("sess-abort")!;
    expect(runtime.abortedCount).toBe(1);
  });
});

describe("HTTP server — SSE", () => {
  it("SSE replays buffered events and streams live events", async () => {
    // Fire a task first so the runtime emits events into the buffer.
    const taskRes = await req("/v1/task", {
      method: "POST",
      body: JSON.stringify({ session_id: "sess-sse", text: "hi" }),
    });
    expect(taskRes.status).toBe(202);
    // Wait for the fake runtime to flush its two events.
    await new Promise((r) => setTimeout(r, 80));

    const resp = await req("/v1/session/sess-sse/events", { method: "GET" });
    expect(resp.status).toBe(200);
    expect(resp.headers.get("content-type")).toContain("text/event-stream");

    const reader = resp.body!.getReader();
    const decoder = new TextDecoder();
    let buf = "";
    const eventTypes: string[] = [];
    // Pull until we have both replayed events.
    const deadline = Date.now() + 3000;
    while (eventTypes.length < 2 && Date.now() < deadline) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      for (;;) {
        const nn = buf.indexOf("\n\n");
        if (nn < 0) break;
        const frame = buf.slice(0, nn);
        buf = buf.slice(nn + 2);
        const dataMatch = /data:\s*(.*)$/s.exec(frame);
        if (!dataMatch) continue;
        const payload = JSON.parse(dataMatch[1]!);
        eventTypes.push(payload.type);
      }
    }
    expect(eventTypes).toEqual(["turn_started", "turn_completed"]);
    await reader.cancel();
  }, 10_000);
});
