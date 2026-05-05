import { describe, expect, it } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentRuntime, wireRpcContext } from "../src/runtime.js";
import type { PregelStreamEvent } from "../src/modes/print.js";
import type { RpcEvent, RpcContext } from "../src/modes/rpc.js";
import { SessionStore } from "../src/session-store.js";
import { DefaultStorageHealth } from "../src/http/storage-health.js";

function mockCompiled(events: PregelStreamEvent[][]) {
  let idx = 0;
  return {
    stream(_input: unknown, _opts: unknown) {
      const batch = events[idx] ?? [];
      idx += 1;
      void _input;
      void _opts;
      return {
        async *[Symbol.asyncIterator]() {
          for (const e of batch) yield e;
        },
      };
    },
  };
}

function captureEmits(): { emit: (e: RpcEvent) => void; events: RpcEvent[] } {
  const events: RpcEvent[] = [];
  return { emit: (e) => events.push(e), events };
}

describe("AgentRuntime.prompt", () => {
  it("emits turn_start, translated stream events, and turn_end with stop_reason", async () => {
    const compiled = mockCompiled([
      [
        { event: "token", token: "hello" },
        { event: "custom", name: "message_end", data: { stop_reason: "end_turn" } },
      ],
    ]);
    const cap = captureEmits();
    const rt = new AgentRuntime({ compiled, threadId: "t-1", emit: cap.emit });
    await rt.prompt({ text: "hi" });

    const types = cap.events.map((e) => e.type);
    expect(types[0]).toBe("turn_start");
    expect(types).toContain("text_delta");
    expect(types[types.length - 1]).toBe("turn_end");
    const end = cap.events[cap.events.length - 1] as RpcEvent & { stop_reason: string };
    expect(end.stop_reason).toBe("end_turn");
  });

  it("turn_index increments across calls", async () => {
    const compiled = mockCompiled([[], []]);
    const cap = captureEmits();
    const rt = new AgentRuntime({ compiled, threadId: "t-1", emit: cap.emit });
    await rt.prompt({ text: "a" });
    await rt.prompt({ text: "b" });
    const starts = cap.events.filter((e) => e.type === "turn_start") as Array<RpcEvent & { turn_index: number }>;
    expect(starts.length).toBe(2);
    expect(starts[0]?.turn_index).toBe(1);
    expect(starts[1]?.turn_index).toBe(2);
  });
});

describe("AgentRuntime queue events", () => {
  it("steer() pushes to steering + emits queue_update", () => {
    const cap = captureEmits();
    const rt = new AgentRuntime({ compiled: mockCompiled([]), threadId: "t", emit: cap.emit });
    rt.steer("side note");
    const snap = rt.queueSnapshot;
    expect(snap.steering.length).toBe(1);
    expect(snap.steering[0]?.text).toBe("side note");
    expect(cap.events.find((e) => e.type === "queue_update")).toBeDefined();
  });

  it("followUpMsg() pushes to follow_up + emits queue_update", () => {
    const cap = captureEmits();
    const rt = new AgentRuntime({ compiled: mockCompiled([]), threadId: "t", emit: cap.emit });
    rt.followUpMsg("later");
    expect(rt.queueSnapshot.follow_up[0]?.text).toBe("later");
  });

  it("records storage degradation when durable queue enqueue fails", async () => {
    const dir = await mkdtemp(join(tmpdir(), "oni-runtime-storage-"));
    const store = new SessionStore(join(dir, "s.db"));
    const session = store.create({ cwd: dir, model: "mock" });
    const health = new DefaultStorageHealth();
    const healthEvents: Array<{ type: string; source: string }> = [];
    health.subscribe((event) => healthEvents.push(event));
    store.close();
    try {
      const cap = captureEmits();
      const rt = new AgentRuntime({
        compiled: mockCompiled([]),
        threadId: session.id,
        emit: cap.emit,
        sessionStore: store,
        storageHealth: health,
        agentIdProvider: () => "agent-storage-test",
      });
      rt.steer("side note");
      expect(healthEvents).toContainEqual(
        expect.objectContaining({
          type: "storage_degraded",
          source: "session_store.queue_enqueue",
        }),
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("prompt drains the queue into the user message prefix", async () => {
    const compiled = mockCompiled([[]]);
    const cap = captureEmits();
    const rt = new AgentRuntime({ compiled, threadId: "t", emit: cap.emit });
    rt.steer("STEER");
    rt.followUpMsg("FOLLOW");
    await rt.prompt({ text: "main" });
    // Queue should be empty after drain.
    expect(rt.queueSnapshot.steering).toEqual([]);
    expect(rt.queueSnapshot.follow_up).toEqual([]);
    // Should have emitted queue_update(s).
    const qEvents = cap.events.filter((e) => e.type === "queue_update");
    expect(qEvents.length).toBeGreaterThanOrEqual(2);
  });
});

describe("AgentRuntime abort", () => {
  it("abort() stops the stream mid-turn", async () => {
    // Emit many events; abort early.
    const compiled = {
      stream() {
        return {
          async *[Symbol.asyncIterator]() {
            for (let i = 0; i < 5; i++) {
              yield { event: "token" as const, token: `t${i}` };
              // Give the abort handler a tick to fire.
              await new Promise((r) => setTimeout(r, 10));
            }
          },
        };
      },
    };
    const cap = captureEmits();
    const rt = new AgentRuntime({ compiled, threadId: "t", emit: cap.emit });
    const promise = rt.prompt({ text: "hi" });
    setTimeout(() => rt.abort(), 15);
    await promise;
    const deltas = cap.events.filter((e) => e.type === "text_delta");
    expect(deltas.length).toBeLessThan(5);
  });

  it("second prompt while first is inflight queues as follow_up", async () => {
    const compiled = {
      stream() {
        return {
          async *[Symbol.asyncIterator]() {
            await new Promise((r) => setTimeout(r, 30));
          },
        };
      },
    };
    const cap = captureEmits();
    const rt = new AgentRuntime({ compiled, threadId: "t", emit: cap.emit });
    const p1 = rt.prompt({ text: "first" });
    await rt.prompt({ text: "second" }); // should queue, not start a new turn
    expect(rt.queueSnapshot.follow_up.some((i) => i.text === "second")).toBe(true);
    await p1;
  });
});

describe("wireRpcContext", () => {
  it("attaches runtime hooks to ctx.onPrompt / onSteer / onFollowUp / onAbort", () => {
    const cap = captureEmits();
    const rt = new AgentRuntime({ compiled: mockCompiled([]), threadId: "t", emit: cap.emit });
    const ctx: Partial<RpcContext> = {};
    wireRpcContext(ctx as RpcContext, rt);
    expect(typeof ctx.onPrompt).toBe("function");
    expect(typeof ctx.onSteer).toBe("function");
    expect(typeof ctx.onFollowUp).toBe("function");
    expect(typeof ctx.onAbort).toBe("function");
  });
});
