import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionStore } from "../../src/session-store.js";
import { createRpcHandlers, handleRpcLine, runRpcServer, type RpcContext, type RpcResponse } from "../../src/modes/rpc.js";
import { OutputGuard } from "../../src/output-guard.js";
import type { ModelRecord } from "../../src/model-resolver.js";

function captureSink(): { sink: { write: (s: string) => boolean }; lines: () => Record<string, unknown>[] } {
  let buf = "";
  return {
    sink: { write: (s: string) => { buf += s; return true; } },
    lines: () => buf.split("\n").filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>),
  };
}

const MODEL_REGISTRY: ModelRecord[] = [
  { provider: "anthropic", id: "claude-sonnet-4-6", isAlias: true, capabilities: { reasoning: true } },
  { provider: "openai", id: "gpt-4o", isAlias: true, capabilities: { reasoning: false } },
];

async function tempSessionStore(): Promise<{ store: SessionStore; clean: () => Promise<void> }> {
  const root = await mkdtemp(join(tmpdir(), "oni-rpc-"));
  const store = new SessionStore(join(root, "sessions.db"));
  return {
    store,
    clean: async () => {
      store.close();
      await rm(root, { recursive: true, force: true });
    },
  };
}

function makeCtx(store: SessionStore): RpcContext {
  return {
    sessionStore: store,
    currentSessionId: null,
    modelRegistry: MODEL_REGISTRY,
    autoCompaction: true,
    autoRetry: true,
    currentModel: { provider: "anthropic", id: "claude-sonnet-4-6" },
    currentThinking: "off",
  };
}

describe("handleRpcLine — response shape + error handling", () => {
  let fs: Awaited<ReturnType<typeof tempSessionStore>>;
  beforeEach(async () => { fs = await tempSessionStore(); });
  afterEach(async () => { await fs.clean(); });

  it("unknown command → success=false with error + id preserved", async () => {
    const cap = captureSink();
    const guard = new OutputGuard({ target: cap.sink, jsonLines: true });
    const handlers = createRpcHandlers();
    const ctx = makeCtx(fs.store);
    await handleRpcLine(JSON.stringify({ id: "x1", type: "bogus" }), handlers, ctx, guard);
    const lines = cap.lines();
    const resp = lines.find((l) => l.type === "response") as RpcResponse;
    expect(resp.id).toBe("x1");
    expect(resp.success).toBe(false);
    expect(resp.error).toMatch(/unknown command/);
  });

  it("invalid JSON → success=false (no id)", async () => {
    const cap = captureSink();
    const guard = new OutputGuard({ target: cap.sink, jsonLines: true });
    await handleRpcLine("{not json", createRpcHandlers(), makeCtx(fs.store), guard);
    const resp = cap.lines()[0] as RpcResponse;
    expect(resp.success).toBe(false);
    expect(resp.error).toMatch(/invalid JSON/);
  });

  it("exceptions from handlers surface as success=false responses", async () => {
    const cap = captureSink();
    const guard = new OutputGuard({ target: cap.sink, jsonLines: true });
    const ctx = makeCtx(fs.store); // no currentSessionId -> set_session_name throws
    await handleRpcLine(JSON.stringify({ id: "e1", type: "set_session_name", name: "X" }), createRpcHandlers(), ctx, guard);
    const resp = cap.lines()[0] as RpcResponse;
    expect(resp.id).toBe("e1");
    expect(resp.success).toBe(false);
    expect(resp.error).toMatch(/no active session/);
  });
});

describe("handleRpcLine — coverage of v1 commands (non-graph)", () => {
  let fs: Awaited<ReturnType<typeof tempSessionStore>>;
  beforeEach(async () => { fs = await tempSessionStore(); });
  afterEach(async () => { await fs.clean(); });

  async function call(cmd: string, args: Record<string, unknown>, ctx: RpcContext): Promise<RpcResponse> {
    const cap = captureSink();
    const guard = new OutputGuard({ target: cap.sink, jsonLines: true });
    await handleRpcLine(JSON.stringify({ id: "x", type: cmd, ...args }), createRpcHandlers(), ctx, guard);
    return cap.lines()[0] as RpcResponse;
  }

  it("new_session creates and selects", async () => {
    const ctx = makeCtx(fs.store);
    const r = await call("new_session", { cwd: "/tmp", firstUserMessage: "hello world" }, ctx);
    expect(r.success).toBe(true);
    const data = r.data as { id: string; name: string };
    expect(data.name).toBe("hello world");
    expect(ctx.currentSessionId).toBe(data.id);
  });

  it("list_sessions / get_state / get_messages after create", async () => {
    const ctx = makeCtx(fs.store);
    const created = await call("new_session", { cwd: "/tmp" }, ctx);
    const createdId = (created.data as { id: string }).id;
    fs.store.appendEntry({ thread_id: createdId, parent_id: null, kind: "message", payload: { role: "user", content: "hi" } });

    const list = await call("list_sessions", {}, ctx);
    expect((list.data as unknown[]).length).toBe(1);

    const state = await call("get_state", {}, ctx);
    expect((state.data as { id: string }).id).toBe(createdId);

    const messages = await call("get_messages", {}, ctx);
    expect(Array.isArray(messages.data)).toBe(true);
    expect((messages.data as unknown[]).length).toBeGreaterThan(0);
  });

  it("switch_session / set_session_name", async () => {
    const ctx = makeCtx(fs.store);
    const a = await call("new_session", { cwd: "/tmp" }, ctx);
    const b = await call("new_session", { cwd: "/tmp" }, ctx);
    const aId = (a.data as { id: string }).id;
    const bId = (b.data as { id: string }).id;

    const switched = await call("switch_session", { session_id: aId }, ctx);
    expect(switched.success).toBe(true);
    expect(ctx.currentSessionId).toBe(aId);

    const named = await call("set_session_name", { name: "my-session" }, ctx);
    expect(named.success).toBe(true);
    expect((named.data as { name: string }).name).toBe("my-session");

    const missing = await call("switch_session", { session_id: "nope" }, ctx);
    expect(missing.success).toBe(false);
    void bId;
  });

  it("model + thinking commands", async () => {
    const ctx = makeCtx(fs.store);
    const models = await call("get_available_models", {}, ctx);
    expect((models.data as unknown[]).length).toBe(MODEL_REGISTRY.length);

    const setM = await call("set_model", { provider: "openai", model_id: "gpt-4o" }, ctx);
    expect(setM.success).toBe(true);
    expect(ctx.currentModel).toEqual({ provider: "openai", id: "gpt-4o" });

    const badM = await call("set_model", { provider: "anthropic", model_id: "not-a-real-id" }, ctx);
    expect(badM.success).toBe(false);

    const setT = await call("set_thinking_level", { level: "high" }, ctx);
    expect(setT.success).toBe(true);
    expect(ctx.currentThinking).toBe("high");

    const badT = await call("set_thinking_level", { level: "nope" }, ctx);
    expect(badT.success).toBe(false);
  });

  it("toggles: set_auto_compaction / set_auto_retry", async () => {
    const ctx = makeCtx(fs.store);
    const r1 = await call("set_auto_compaction", { enabled: false }, ctx);
    expect(r1.success).toBe(true);
    expect(ctx.autoCompaction).toBe(false);
    const r2 = await call("set_auto_retry", { enabled: false }, ctx);
    expect(ctx.autoRetry).toBe(false);
    void r2;
  });

  it("fork creates new thread rooted at the selected entry", async () => {
    const ctx = makeCtx(fs.store);
    const meta = fs.store.create({ cwd: "/tmp", model: "m", firstUserMessage: "hi" });
    ctx.currentSessionId = meta.id;
    const entry = fs.store.appendEntry({ thread_id: meta.id, parent_id: null, kind: "message", payload: { role: "user", content: "x" } });
    const r = await call("fork", { session_id: meta.id, entry_id: entry.id }, ctx);
    expect(r.success).toBe(true);
    const data = r.data as { new_thread_id: string };
    expect(data.new_thread_id).not.toBe(meta.id);
    expect(ctx.currentSessionId).toBe(data.new_thread_id);
  });

  it("get_fork_entries returns eligible entries", async () => {
    const ctx = makeCtx(fs.store);
    const meta = fs.store.create({ cwd: "/tmp", model: "m" });
    ctx.currentSessionId = meta.id;
    fs.store.appendEntry({ thread_id: meta.id, parent_id: null, kind: "message", payload: {} });
    fs.store.appendEntry({ thread_id: meta.id, parent_id: null, kind: "label", payload: { text: "hi" } });
    fs.store.appendEntry({ thread_id: meta.id, parent_id: null, kind: "custom", payload: {} });
    const r = await call("get_fork_entries", {}, ctx);
    expect(r.success).toBe(true);
    const data = r.data as { kind: string }[];
    // custom is excluded by the handler; message + label included (label count = 1, message = 1 -> 2).
    expect(data.every((e) => e.kind !== "custom")).toBe(true);
    expect(data.length).toBe(2);
  });

  it("get_session_stats", async () => {
    const ctx = makeCtx(fs.store);
    const meta = fs.store.create({ cwd: "/tmp", model: "m", firstUserMessage: "hey" });
    ctx.currentSessionId = meta.id;
    fs.store.appendEntry({ thread_id: meta.id, parent_id: null, kind: "message", payload: {} });
    const r = await call("get_session_stats", {}, ctx);
    const data = r.data as { entry_count: number; message_count: number; name: string };
    expect(data.message_count).toBe(1);
    expect(data.entry_count).toBe(1);
    expect(data.name).toBe("hey");
  });

  it("get_commands returns the handler list", async () => {
    const ctx = makeCtx(fs.store);
    const r = await call("get_commands", {}, ctx);
    const data = r.data as string[];
    expect(data).toContain("prompt");
    expect(data).toContain("list_sessions");
    expect(data).toContain("get_commands");
  });

  it("prompt without onPrompt hook errors (graph wiring deferred to G15a)", async () => {
    const ctx = makeCtx(fs.store);
    const r = await call("prompt", { text: "hi" }, ctx);
    expect(r.success).toBe(false);
    expect(r.error).toMatch(/graph-turn hook/);
  });

  it("prompt with an onPrompt hook succeeds", async () => {
    const ctx = makeCtx(fs.store);
    let called = false;
    ctx.onPrompt = async (args) => {
      expect(args.text).toBe("hello");
      called = true;
    };
    const r = await call("prompt", { text: "hello" }, ctx);
    expect(r.success).toBe(true);
    expect(called).toBe(true);
  });
});

describe("runRpcServer — stream loop", () => {
  let fs: Awaited<ReturnType<typeof tempSessionStore>>;
  beforeEach(async () => { fs = await tempSessionStore(); });
  afterEach(async () => { await fs.clean(); });

  async function* lines(arr: string[]): AsyncIterable<string> {
    for (const l of arr) yield l;
  }

  it("set_model / set_thinking_level / set_auto_* emit state_change events", async () => {
    const cap = captureSink();
    const ctx = makeCtx(fs.store);
    await runRpcServer({
      stdin: lines([
        JSON.stringify({ id: "1", type: "set_model", provider: "openai", model_id: "gpt-4o" }),
        JSON.stringify({ id: "2", type: "set_thinking_level", level: "high" }),
        JSON.stringify({ id: "3", type: "set_auto_compaction", enabled: false }),
        JSON.stringify({ id: "4", type: "set_auto_retry", enabled: false }),
      ]),
      stdout: cap.sink,
      ctx,
    });
    const out = cap.lines();
    const stateEvents = out.filter((l) => l.type === "state_change");
    expect(stateEvents.length).toBe(4);
    expect(stateEvents.map((e) => e.field)).toEqual(["model", "thinking_level", "auto_compaction", "auto_retry"]);
    expect(stateEvents[0]?.value).toBe("openai/gpt-4o");
  });

  it("S13 — run_swarm dispatches to ctx.onRunSwarm with the full args envelope", async () => {
    const cap = captureSink();
    const ctx = makeCtx(fs.store);
    let received: unknown = null;
    ctx.onRunSwarm = async (args) => {
      received = args;
      return {
        swarm_id: "swarm_test",
        topology: args.topology,
        status: "completed",
        tasks: [],
        duration_ms: 1,
      };
    };
    await runRpcServer({
      stdin: lines([
        JSON.stringify({
          id: "1",
          type: "run_swarm",
          topology: "fan_out",
          tasks: [{ prompt: "p1" }, { prompt: "p2" }],
        }),
      ]),
      stdout: cap.sink,
      ctx,
    });
    const out = cap.lines();
    const resp = out.find((l) => l.id === "1") as RpcResponse | undefined;
    expect(resp?.success).toBe(true);
    expect((resp?.data as { topology: string }).topology).toBe("fan_out");
    expect((received as { topology: string }).topology).toBe("fan_out");
    expect((received as { tasks: unknown[] }).tasks).toHaveLength(2);
  });

  it("S13 — run_swarm rejects unknown topology", async () => {
    const cap = captureSink();
    const ctx = makeCtx(fs.store);
    ctx.onRunSwarm = async () => {
      throw new Error("should not be called");
    };
    await runRpcServer({
      stdin: lines([
        JSON.stringify({ id: "1", type: "run_swarm", topology: "bogus", tasks: [] }),
      ]),
      stdout: cap.sink,
      ctx,
    });
    const out = cap.lines();
    const resp = out.find((l) => l.id === "1") as RpcResponse | undefined;
    expect(resp?.success).toBe(false);
    expect(resp?.error).toContain("topology");
  });

  it("S14 — start_coordinator dispatches to ctx.onStartCoordinator", async () => {
    const cap = captureSink();
    const ctx = makeCtx(fs.store);
    let received: unknown = null;
    ctx.onStartCoordinator = async (args) => {
      received = args;
      return {
        coordinator_id: "coord_test",
        status: "completed",
        workers: [
          { index: 0, profile: "researcher", subagent_id: "sa_1", status: "completed" },
        ],
        scratchpad_final: {},
        duration_ms: 1,
      };
    };
    await runRpcServer({
      stdin: lines([
        JSON.stringify({
          id: "1",
          type: "start_coordinator",
          brief: "B",
          workers: [{ profile: "researcher", prompt: "r" }],
        }),
      ]),
      stdout: cap.sink,
      ctx,
    });
    const out = cap.lines();
    const resp = out.find((l) => l.id === "1") as RpcResponse | undefined;
    expect(resp?.success).toBe(true);
    expect((resp?.data as { coordinator_id: string }).coordinator_id).toBe("coord_test");
    expect((received as { brief: string }).brief).toBe("B");
  });

  it("S14 — scratchpad_read / write / append / delete dispatch to ctx callbacks", async () => {
    const cap = captureSink();
    const ctx = makeCtx(fs.store);
    const calls: string[] = [];
    ctx.onScratchpadRead = async (args) => {
      calls.push(`read:${args.coordinator_id}:${args.key ?? "*"}`);
      return { value: "hello" };
    };
    ctx.onScratchpadWrite = async (args) => {
      calls.push(`write:${args.coordinator_id}:${args.key}`);
      return { ok: true };
    };
    ctx.onScratchpadAppend = async (args) => {
      calls.push(`append:${args.coordinator_id}:${args.key}`);
      return { ok: true };
    };
    ctx.onScratchpadDelete = async (args) => {
      calls.push(`delete:${args.coordinator_id}:${args.key}`);
      return { deleted: true };
    };
    await runRpcServer({
      stdin: lines([
        JSON.stringify({ id: "1", type: "scratchpad_write", coordinator_id: "c", key: "k", value: "v" }),
        JSON.stringify({ id: "2", type: "scratchpad_append", coordinator_id: "c", key: "k", value: "x" }),
        JSON.stringify({ id: "3", type: "scratchpad_read", coordinator_id: "c", key: "k" }),
        JSON.stringify({ id: "4", type: "scratchpad_delete", coordinator_id: "c", key: "k" }),
      ]),
      stdout: cap.sink,
      ctx,
    });
    expect(calls).toEqual(["write:c:k", "append:c:k", "read:c:k", "delete:c:k"]);
  });

  it("S14 — list_coordinator_workers dispatches to ctx callback", async () => {
    const cap = captureSink();
    const ctx = makeCtx(fs.store);
    ctx.onListCoordinatorWorkers = async (args) => ({
      coordinator_id: args.coordinator_id,
      workers: [{ index: 0, profile: "researcher", subagent_id: "sa_1", status: "completed" }],
    });
    await runRpcServer({
      stdin: lines([
        JSON.stringify({ id: "1", type: "list_coordinator_workers", coordinator_id: "coord_X" }),
      ]),
      stdout: cap.sink,
      ctx,
    });
    const out = cap.lines();
    const resp = out.find((l) => l.id === "1") as RpcResponse | undefined;
    expect(resp?.success).toBe(true);
    const data = resp?.data as { coordinator_id: string; workers: unknown[] };
    expect(data.coordinator_id).toBe("coord_X");
    expect(data.workers).toHaveLength(1);
  });

  it("emits agent_start/agent_end bookends and processes multiple commands in order", async () => {
    const cap = captureSink();
    const ctx = makeCtx(fs.store);
    await runRpcServer({
      stdin: lines([
        JSON.stringify({ id: "1", type: "new_session", cwd: "/tmp", firstUserMessage: "A" }),
        JSON.stringify({ id: "2", type: "list_sessions" }),
      ]),
      stdout: cap.sink,
      ctx,
    });
    const out = cap.lines();
    expect(out[0]).toMatchObject({ type: "agent_start" });
    expect(out[out.length - 1]).toMatchObject({ type: "agent_end" });
    const resp1 = out.find((l) => l.id === "1");
    const resp2 = out.find((l) => l.id === "2");
    expect(resp1?.success).toBe(true);
    expect(resp2?.success).toBe(true);
  });
});
