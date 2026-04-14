/**
 * StorageHealth × HTTP SSE fan-out — integration.
 *
 * Proves: when a runtime's best-effort durability catch calls
 * `storageHealth.record_failure(...)`, a subscriber on
 * `GET /v1/session/:id/events` sees the resulting `storage_degraded`
 * event. Recovery emits `storage_recovered`.
 */

import { afterEach, describe, expect, it } from "vitest";
import {
  createHttpServer,
  type HttpServerHandle,
  type HttpServerPromptingRuntime,
} from "../../src/http/server.js";
import { SessionPool, type PooledEvent } from "../../src/http/session-pool.js";
import { DefaultStorageHealth } from "../../src/http/storage-health.js";

const handles: HttpServerHandle[] = [];
afterEach(async () => {
  for (const h of handles.splice(0)) await h.stop();
});

class TriggerRuntime implements HttpServerPromptingRuntime {
  destroyed = false;
  isInFlight = false;
  constructor(
    private readonly onEvent: (e: PooledEvent) => void,
    private readonly health: DefaultStorageHealth,
  ) {}
  async prompt(args: { text: string }): Promise<void> {
    if (args.text === "fail") {
      this.health.record_failure("session_store.append_entry", new Error("disk full"));
    } else if (args.text === "recover") {
      this.health.record_recovery("session_store.append_entry");
    }
    this.onEvent({ type: "turn_end", turn_index: 0, stop_reason: "ok" });
  }
  followUpMsg(_: string): void {}
  abort(): void {}
  async destroy(): Promise<void> { this.destroyed = true; }
}

async function readSseFrames(base: string, sessionId: string, nFrames: number): Promise<PooledEvent[]> {
  const res = await fetch(`${base}/v1/session/${sessionId}/events`, {
    headers: { "x-api-key": "k1" },
  });
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  const events: PooledEvent[] = [];
  let buffer = "";
  while (events.length < nFrames) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const chunks = buffer.split("\n\n");
    buffer = chunks.pop() ?? "";
    for (const chunk of chunks) {
      const line = chunk.split("\n").find((l) => l.startsWith("data: "));
      if (!line) continue;
      events.push(JSON.parse(line.slice(6)) as PooledEvent);
      if (events.length >= nFrames) break;
    }
  }
  try { reader.cancel(); } catch { /* */ }
  return events;
}

describe("storage health — SSE fan-out", () => {
  it("storage_degraded event reaches SSE subscribers on any active session", async () => {
    const health = new DefaultStorageHealth({ debounceMs: 10_000 });
    const pool = new SessionPool<TriggerRuntime>();
    const h = createHttpServer<TriggerRuntime>({
      pool,
      apiKeys: ["k1"],
      storageHealth: health,
      runtimeFactory: async ({ onEvent }) => new TriggerRuntime(onEvent, health),
    });
    handles.push(h);
    const { port, host } = await h.start();
    const base = `http://${host}:${port}`;

    // Create session so the pool has an active entry to broadcast into.
    const r1 = await fetch(`${base}/v1/task`, {
      method: "POST",
      headers: { "x-api-key": "k1", "content-type": "application/json" },
      body: JSON.stringify({ text: "fail", session_id: "sess-health" }),
    });
    expect(r1.status).toBe(202);

    // Read SSE until we see storage_degraded (plus turn_end).
    const frames = await readSseFrames(base, "sess-health", 2);
    const types = frames.map((f) => f.type);
    expect(types).toContain("storage_degraded");
    const degraded = frames.find((f) => f.type === "storage_degraded")!;
    expect((degraded as { source: string }).source).toBe("session_store.append_entry");
    expect((degraded as { error_message: string }).error_message).toBe("disk full");
  });

  it("storage_recovered follows a prior degraded event", async () => {
    const health = new DefaultStorageHealth({ debounceMs: 10_000 });
    const pool = new SessionPool<TriggerRuntime>();
    const h = createHttpServer<TriggerRuntime>({
      pool,
      apiKeys: ["k1"],
      storageHealth: health,
      runtimeFactory: async ({ onEvent }) => new TriggerRuntime(onEvent, health),
    });
    handles.push(h);
    const { port, host } = await h.start();
    const base = `http://${host}:${port}`;

    await fetch(`${base}/v1/task`, {
      method: "POST",
      headers: { "x-api-key": "k1", "content-type": "application/json" },
      body: JSON.stringify({ text: "fail", session_id: "sess-rec" }),
    });
    // Follow-up turn triggers recovery via followUpMsg is void — use a
    // second POST /v1/task to the same session.
    await fetch(`${base}/v1/task`, {
      method: "POST",
      headers: { "x-api-key": "k1", "content-type": "application/json" },
      body: JSON.stringify({ text: "recover", session_id: "sess-rec" }),
    });

    // Need up to 4 frames: degraded, turn_end, recovered, turn_end.
    const frames = await readSseFrames(base, "sess-rec", 4);
    const types = frames.map((f) => f.type);
    expect(types).toContain("storage_degraded");
    expect(types).toContain("storage_recovered");
  });
});
