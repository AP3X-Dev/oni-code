import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtemp, rm, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DriverEvent, DriverRequest, LLMStreamDriver } from "../../src/llm-driver.js";
import { SessionStore } from "../../src/session-store.js";
import { ToolHost } from "../../src/tool-host.js";
import { registerBuiltinTools } from "../../src/tools/index.js";
import { compileCodingAgentGraph } from "../../src/graph.js";
import { AgentRuntime } from "../../src/runtime.js";
import { defaultSettings } from "../../src/defaults.js";
import type { Settings } from "../../src/types.js";

/**
 * S09 integration tests — checkpoint + queue durability + interrupted-turn
 * detection + resume.
 *
 * Live path: real SessionStore in tmpdir, real graph, scripted LLM drivers.
 * Real tool host with one scripted tool for retry/abandon exercises.
 */

class EndTurnDriver implements LLMStreamDriver {
  // Ends immediately — used when we just need a no-op turn to drain the queue.
  async *stream(_req: DriverRequest): AsyncIterable<DriverEvent> {
    yield { type: "text_delta", text: "ok" };
    yield { type: "stop", reason: "end_turn" };
  }
}

class ToolThenEndDriver implements LLMStreamDriver {
  // Emits N tool_calls across N+1 consecutive turns, then ends.
  public calls = 0;
  constructor(private readonly toolCalls: Array<{ id: string; name: string; args: Record<string, unknown> }>) {}
  async *stream(_req: DriverRequest): AsyncIterable<DriverEvent> {
    const next = this.toolCalls[this.calls];
    this.calls += 1;
    if (!next) {
      yield { type: "text_delta", text: "done" };
      yield { type: "stop", reason: "end_turn" };
      return;
    }
    yield {
      type: "tool_call",
      id: next.id,
      name: next.name,
      args: next.args,
    };
    yield { type: "stop", reason: "tool_use" };
  }
}

async function tempRoots(): Promise<{ cwd: string; configRoot: string; clean: () => Promise<void> }> {
  const root = await mkdtemp(join(tmpdir(), "oni-s09-"));
  const cwd = join(root, "project");
  const configRoot = join(root, "configRoot");
  await mkdir(cwd, { recursive: true });
  await mkdir(configRoot, { recursive: true });
  return { cwd, configRoot, clean: () => rm(root, { recursive: true, force: true }) };
}

type RuntimeBundle = {
  runtime: AgentRuntime;
  emitted: Array<{ type: string; [k: string]: unknown }>;
  store: SessionStore;
  threadId: string;
  close: () => Promise<void>;
};

async function buildRuntime(opts: {
  cwd: string;
  configRoot: string;
  driver: LLMStreamDriver;
  settings?: Settings;
  threadId?: string;
  toolSetup?: (host: ToolHost) => void;
  store?: SessionStore;
  dbPath?: string;
  registerBuiltins?: boolean;
}): Promise<RuntimeBundle> {
  const toolHost = new ToolHost();
  if (opts.registerBuiltins !== false) {
    registerBuiltinTools(toolHost, { cwd: opts.cwd });
  }
  if (opts.toolSetup) opts.toolSetup(toolHost);

  const dbPath = opts.dbPath ?? join(opts.configRoot, "sessions.db");
  const store = opts.store ?? new SessionStore(dbPath);
  const threadId =
    opts.threadId ?? store.create({ cwd: opts.cwd, model: "mock" }).id;
  const settings = opts.settings ?? defaultSettings();

  // S09 — late-bound ref so `emitCheckpoint` forwarded to the graph can call
  // into the runtime (constructed after the graph is compiled).
  const runtimeRef: { current: AgentRuntime | null } = { current: null };
  const { compiled, checkpointer } = await compileCodingAgentGraph({
    toolHost,
    driver: opts.driver,
    cwd: opts.cwd,
    configRoot: opts.configRoot,
    modelName: "mock",
    thinkingLevel: "off",
    sessionStore: store,
    threadId,
    dbPath,
    emitCheckpoint: (info) => runtimeRef.current?.emitCheckpoint(info),
  });

  const emitted: Array<{ type: string; [k: string]: unknown }> = [];
  const runtime = new AgentRuntime({
    compiled: compiled as unknown as import("../../src/runtime.js").CompiledGraphLike,
    threadId,
    emit: (e) => emitted.push(e as { type: string; [k: string]: unknown }),
    settings,
    skills: [],
    sessionStore: store,
    checkpointer,
    toolHost,
  });
  runtimeRef.current = runtime;

  return {
    runtime,
    emitted,
    store,
    threadId,
    close: async () => {
      await runtime.destroy();
      checkpointer.close();
      if (!opts.store) store.close();
    },
  };
}

// ---------------------------------------- T10 — N=2 subagent isolation --

describe("S09 — N=2 subagent isolation", () => {
  let t: Awaited<ReturnType<typeof tempRoots>>;
  beforeEach(async () => {
    t = await tempRoots();
  });
  afterEach(async () => {
    await t.clean();
  });

  it("parent interruption does not cascade to subagent thread queues", async () => {
    const dbPath = join(t.configRoot, "sessions.db");
    const store = new SessionStore(dbPath);

    // Parent thread: seed an orphan tool_call + 2 steering enqueues.
    const parent = store.create({ cwd: t.cwd, model: "mock" });
    store.appendEntry({
      thread_id: parent.id,
      parent_id: null,
      kind: "custom",
      payload: { type: "turn_start", turn_index: 1, agent_id: "agent-parent" },
    });
    store.appendEntry({
      thread_id: parent.id,
      parent_id: store.getLeaf(parent.id),
      kind: "queue_enqueue",
      payload: {
        queue: "steering",
        item_id: "p-s-1",
        text: "parent-steer-1",
        enqueued_at: Date.now(),
        agent_id: "agent-parent",
      },
    });
    store.appendEntry({
      thread_id: parent.id,
      parent_id: store.getLeaf(parent.id),
      kind: "queue_enqueue",
      payload: {
        queue: "steering",
        item_id: "p-s-2",
        text: "parent-steer-2",
        enqueued_at: Date.now(),
        agent_id: "agent-parent",
      },
    });
    store.appendEntry({
      thread_id: parent.id,
      parent_id: store.getLeaf(parent.id),
      kind: "message",
      payload: {
        role: "assistant",
        content: [{ type: "tool_use", id: "tc-parent-orphan", name: "bash", input: {} }],
      },
    });

    // Subagent thread: 1 steering enqueue; no orphan; turn_start + turn_end (clean).
    const sub = store.create({ cwd: t.cwd, model: "mock" });
    store.appendEntry({
      thread_id: sub.id,
      parent_id: null,
      kind: "queue_enqueue",
      payload: {
        queue: "steering",
        item_id: "s-s-1",
        text: "sub-steer-1",
        enqueued_at: Date.now(),
        agent_id: "agent-sub",
      },
    });

    // Scan all threads — only parent should appear.
    const reports = store.detectInterruptedTurns({});
    expect(reports.map((r) => r.thread_id)).toEqual([parent.id]);

    // Subagent's steering queue state intact.
    const subQueue = store.getActiveQueue(sub.id, "steering");
    expect(subQueue.map((i) => i.text)).toEqual(["sub-steer-1"]);

    // Parent's steering queue is still intact too (orphan doesn't drain it).
    const parentQueue = store.getActiveQueue(parent.id, "steering");
    expect(parentQueue.map((i) => i.text)).toEqual(["parent-steer-1", "parent-steer-2"]);

    store.close();
  });
});

// -------------------------------------- T9 — list_queue + clear_queue RPCs --

describe("S09 — list_queue + clear_queue RPCs", () => {
  let t: Awaited<ReturnType<typeof tempRoots>>;
  beforeEach(async () => {
    t = await tempRoots();
  });
  afterEach(async () => {
    await t.clean();
  });

  it("list_queue returns current active queue state for a thread", async () => {
    const dbPath = join(t.configRoot, "sessions.db");
    const store = new SessionStore(dbPath);
    const bundle = await buildRuntime({
      cwd: t.cwd,
      configRoot: t.configRoot,
      driver: new EndTurnDriver(),
      store,
      dbPath,
    });
    try {
      bundle.runtime.steer("one");
      bundle.runtime.steer("two");
      bundle.runtime.followUpMsg("three");
      const steering = store.getActiveQueue(bundle.threadId, "steering");
      const follow_up = store.getActiveQueue(bundle.threadId, "follow_up");
      expect(steering.map((i) => i.text)).toEqual(["one", "two"]);
      expect(follow_up.map((i) => i.text)).toEqual(["three"]);
    } finally {
      await bundle.close();
      store.close();
    }
  });

  it("clearQueue synthesizes a drain without triggering a prompt", async () => {
    const dbPath = join(t.configRoot, "sessions.db");
    const store = new SessionStore(dbPath);
    const bundle = await buildRuntime({
      cwd: t.cwd,
      configRoot: t.configRoot,
      driver: new EndTurnDriver(),
      store,
      dbPath,
    });
    try {
      bundle.runtime.steer("a");
      bundle.runtime.steer("b");
      const cleared = bundle.runtime.clearQueue("steering");
      expect(cleared).toHaveLength(2);
      expect(bundle.runtime.queueSnapshot.steering).toEqual([]);
      // queue_drain entry persisted.
      const entries = store.entries(bundle.threadId);
      const drains = entries.filter((e) => e.kind === "queue_drain");
      expect(drains.length).toBe(1);
      // No turn happened — no turn_start / turn_end entries.
      const turnStarts = entries.filter(
        (e) =>
          e.kind === "custom" &&
          (e.payload as Record<string, unknown>).type === "turn_start",
      );
      expect(turnStarts.length).toBe(0);
      // queue_update event emitted with empty arrays.
      const qu = bundle.emitted.filter((e) => e.type === "queue_update");
      const last = qu[qu.length - 1]!;
      expect(last.steering).toEqual([]);
    } finally {
      await bundle.close();
      store.close();
    }
  });
});

// ----------------------------------------------------- T8 — resume RPC --

describe("S09 — resume RPC strategies", () => {
  let t: Awaited<ReturnType<typeof tempRoots>>;
  beforeEach(async () => {
    t = await tempRoots();
  });
  afterEach(async () => {
    await t.clean();
  });

  async function buildWithOrphan(opts: {
    toolName: string;
    toolArgs: Record<string, unknown>;
    handler?: (args: unknown) => Promise<{
      tool_name: string;
      success: boolean;
      output: string;
      error?: string;
    }>;
  }): Promise<RuntimeBundle> {
    const dbPath = join(t.configRoot, "sessions.db");
    const store = new SessionStore(dbPath);
    const session = store.create({ cwd: t.cwd, model: "mock" });
    const thread = session.id;
    store.appendEntry({
      thread_id: thread,
      parent_id: null,
      kind: "custom",
      payload: { type: "turn_start", turn_index: 3, agent_id: "agent-prev" },
    });
    store.appendEntry({
      thread_id: thread,
      parent_id: store.getLeaf(thread),
      kind: "message",
      payload: {
        role: "assistant",
        content: [
          { type: "tool_use", id: "tc-o", name: opts.toolName, input: opts.toolArgs },
        ],
      },
    });
    const bundle = await buildRuntime({
      cwd: t.cwd,
      configRoot: t.configRoot,
      driver: new EndTurnDriver(),
      store,
      dbPath,
      threadId: thread,
      registerBuiltins: false,
      toolSetup: (h) => {
        if (opts.handler) {
          h.register(opts.toolName, opts.handler as never);
        }
      },
    });
    return bundle;
  }

  it("retry_tool re-invokes the tool and persists a tool_result entry", async () => {
    let invocations = 0;
    const bundle = await buildWithOrphan({
      toolName: "noop",
      toolArgs: { x: 1 },
      handler: async () => {
        invocations += 1;
        return { tool_name: "noop", success: true, output: "retried-ok" };
      },
    });
    try {
      const result = await bundle.runtime.resume("retry_tool");
      expect(invocations).toBe(1);
      expect(result.strategy).toBe("retry_tool");
      expect(result.applied_entries.length).toBeGreaterThan(0);
      const entries = bundle.store.entries(bundle.threadId);
      const toolResults = entries.filter(
        (e) =>
          e.kind === "message" &&
          (e.payload as Record<string, unknown>).role === "tool",
      );
      expect(toolResults.length).toBeGreaterThan(0);
      const resumed = bundle.emitted.find((e) => e.type === "turn_resumed");
      expect(resumed).toBeDefined();
      expect(resumed!.strategy).toBe("retry_tool");
      expect(bundle.runtime.resumable).toBe(false);
    } finally {
      await bundle.close();
      bundle.store.close();
    }
  });

  it("abandon_tool writes synthetic tool_result + turn_end", async () => {
    const bundle = await buildWithOrphan({
      toolName: "write_file",
      toolArgs: { path: "/x" },
    });
    try {
      const result = await bundle.runtime.resume("abandon_tool");
      expect(result.halt_reason).toBe("resumed_after_abandon");
      const entries = bundle.store.entries(bundle.threadId);
      const toolResults = entries.filter(
        (e) =>
          e.kind === "message" &&
          (e.payload as Record<string, unknown>).role === "tool",
      );
      expect(toolResults.length).toBeGreaterThanOrEqual(1);
      const content = (toolResults[toolResults.length - 1]!.payload as {
        content: Array<{ content: string; is_error: boolean }>;
      }).content;
      expect(content[0]!.is_error).toBe(true);
      expect(content[0]!.content).toContain("ABANDONED");
      const turnEnds = entries.filter(
        (e) =>
          e.kind === "custom" &&
          (e.payload as Record<string, unknown>).type === "turn_end",
      );
      expect(turnEnds.length).toBe(1);
      expect((turnEnds[0]!.payload as Record<string, unknown>).stop_reason).toBe(
        "resumed_after_abandon",
      );
    } finally {
      await bundle.close();
      bundle.store.close();
    }
  });

  it("inspect returns report + last 20 entries without writing anything", async () => {
    const bundle = await buildWithOrphan({
      toolName: "write_file",
      toolArgs: {},
    });
    try {
      const before = bundle.store.entries(bundle.threadId).length;
      const result = await bundle.runtime.resume("inspect");
      expect(result.strategy).toBe("inspect");
      expect(result.applied_entries.length).toBeGreaterThan(0); // last-20 list
      const after = bundle.store.entries(bundle.threadId).length;
      expect(after).toBe(before); // no new entries
    } finally {
      await bundle.close();
      bundle.store.close();
    }
  });

  it("list_interrupted_turns enumerates across threads", async () => {
    const dbPath = join(t.configRoot, "sessions.db");
    const store = new SessionStore(dbPath);
    // Thread A: clean.
    const a = store.create({ cwd: t.cwd, model: "mock" });
    store.appendEntry({
      thread_id: a.id,
      parent_id: null,
      kind: "custom",
      payload: { type: "turn_start", turn_index: 1 },
    });
    store.appendEntry({
      thread_id: a.id,
      parent_id: store.getLeaf(a.id),
      kind: "message",
      payload: {
        role: "assistant",
        content: [{ type: "tool_use", id: "a1", name: "t", input: {} }],
      },
    });
    store.appendEntry({
      thread_id: a.id,
      parent_id: store.getLeaf(a.id),
      kind: "message",
      payload: {
        role: "tool",
        content: [{ type: "tool_result", tool_use_id: "a1", content: "ok", is_error: false }],
      },
    });
    store.appendEntry({
      thread_id: a.id,
      parent_id: store.getLeaf(a.id),
      kind: "custom",
      payload: { type: "turn_end", turn_index: 1, stop_reason: "end_turn" },
    });
    // Thread B: orphan.
    const b = store.create({ cwd: t.cwd, model: "mock" });
    store.appendEntry({
      thread_id: b.id,
      parent_id: null,
      kind: "custom",
      payload: { type: "turn_start", turn_index: 1 },
    });
    store.appendEntry({
      thread_id: b.id,
      parent_id: store.getLeaf(b.id),
      kind: "message",
      payload: {
        role: "assistant",
        content: [{ type: "tool_use", id: "b1", name: "t", input: {} }],
      },
    });
    // Thread C: also orphan.
    const c = store.create({ cwd: t.cwd, model: "mock" });
    store.appendEntry({
      thread_id: c.id,
      parent_id: null,
      kind: "custom",
      payload: { type: "turn_start", turn_index: 1 },
    });
    store.appendEntry({
      thread_id: c.id,
      parent_id: store.getLeaf(c.id),
      kind: "message",
      payload: {
        role: "assistant",
        content: [{ type: "tool_use", id: "c1", name: "t", input: {} }],
      },
    });

    const reports = store.detectInterruptedTurns({});
    const ids = reports.map((r) => r.thread_id);
    expect(ids).toContain(b.id);
    expect(ids).toContain(c.id);
    expect(ids).not.toContain(a.id);
    store.close();
  });
});

// ---------------------------------------- T7 — interrupted-turn runtime wire --

describe("S09 — interrupted-turn detection on runtime construction", () => {
  let t: Awaited<ReturnType<typeof tempRoots>>;
  beforeEach(async () => {
    t = await tempRoots();
  });
  afterEach(async () => {
    await t.clean();
  });

  it("fires thread_resumable + marks resumable=true when orphan exists", async () => {
    const dbPath = join(t.configRoot, "sessions.db");
    const store = new SessionStore(dbPath);
    // Simulate a crashed session: turn_start + tool_call, no result, no halt.
    const session = store.create({ cwd: t.cwd, model: "mock" });
    const thread = session.id;
    store.appendEntry({
      thread_id: thread,
      parent_id: null,
      kind: "custom",
      payload: { type: "turn_start", turn_index: 1, agent_id: "agent-old" },
    });
    store.appendEntry({
      thread_id: thread,
      parent_id: store.getLeaf(thread),
      kind: "message",
      payload: {
        role: "assistant",
        content: [{ type: "tool_use", id: "tc-orphan", name: "write_file", input: { path: "/x" } }],
      },
    });

    const bundle = await buildRuntime({
      cwd: t.cwd,
      configRoot: t.configRoot,
      driver: new EndTurnDriver(),
      store,
      dbPath,
      threadId: thread,
    });
    try {
      const resumable = bundle.emitted.find((e) => e.type === "thread_resumable");
      expect(resumable).toBeDefined();
      expect(bundle.runtime.resumable).toBe(true);
      expect(bundle.runtime.resumeReport).not.toBeNull();
      expect(bundle.runtime.resumeReport!.orphan_tool_call_id).toBe("tc-orphan");
    } finally {
      await bundle.close();
      store.close();
    }
  });

  it("detection_on_startup:false suppresses the scan", async () => {
    const dbPath = join(t.configRoot, "sessions.db");
    const store = new SessionStore(dbPath);
    const session = store.create({ cwd: t.cwd, model: "mock" });
    const thread = session.id;
    store.appendEntry({
      thread_id: thread,
      parent_id: null,
      kind: "custom",
      payload: { type: "turn_start", turn_index: 1 },
    });
    store.appendEntry({
      thread_id: thread,
      parent_id: store.getLeaf(thread),
      kind: "message",
      payload: {
        role: "assistant",
        content: [{ type: "tool_use", id: "tc-orphan", name: "write_file", input: {} }],
      },
    });

    const settings = defaultSettings();
    settings.checkpoint.detection_on_startup = false;
    const bundle = await buildRuntime({
      cwd: t.cwd,
      configRoot: t.configRoot,
      driver: new EndTurnDriver(),
      store,
      dbPath,
      threadId: thread,
      settings,
    });
    try {
      expect(bundle.emitted.some((e) => e.type === "thread_resumable")).toBe(false);
      expect(bundle.runtime.resumable).toBe(false);
    } finally {
      await bundle.close();
      store.close();
    }
  });
});

// --------------------------------------------------- T6 — checkpoint emission --

describe("S09 — checkpoint emission", () => {
  let t: Awaited<ReturnType<typeof tempRoots>>;
  beforeEach(async () => {
    t = await tempRoots();
  });
  afterEach(async () => {
    await t.clean();
  });

  it("writes one checkpoint SessionEntry per tool result (default every_n=1)", async () => {
    // Scripted driver: emit 3 tool_calls across 3 turns, then end.
    const driver = new ToolThenEndDriver([
      { id: "tc-1", name: "read_file", args: { path: "/x" } },
      { id: "tc-2", name: "read_file", args: { path: "/y" } },
      { id: "tc-3", name: "read_file", args: { path: "/z" } },
    ]);
    const bundle = await buildRuntime({
      cwd: t.cwd,
      configRoot: t.configRoot,
      driver,
      toolSetup: (h) => {
        h.register("read_file", async () => ({
          tool_name: "read_file",
          success: true,
          output: "file content",
        }));
      },
      registerBuiltins: false,
    });
    try {
      await bundle.runtime.prompt({ text: "go" });
      const entries = bundle.store.entries(bundle.threadId);
      const checkpoints = entries.filter((e) => e.kind === "checkpoint");
      expect(checkpoints.length).toBe(3);
      // Each checkpoint carries a last_tool_call_id.
      const ids = checkpoints.map((e) => (e.payload as Record<string, unknown>).last_tool_call_id);
      expect(ids).toEqual(["tc-1", "tc-2", "tc-3"]);
      // checkpoint_written events emitted.
      const cw = bundle.emitted.filter((e) => e.type === "checkpoint_written");
      expect(cw.length).toBe(3);
    } finally {
      await bundle.close();
    }
  });

  it("every_n_tool_results:2 writes half as many checkpoints", async () => {
    const driver = new ToolThenEndDriver([
      { id: "tc-1", name: "read_file", args: {} },
      { id: "tc-2", name: "read_file", args: {} },
      { id: "tc-3", name: "read_file", args: {} },
      { id: "tc-4", name: "read_file", args: {} },
      { id: "tc-5", name: "read_file", args: {} },
    ]);
    const settings = defaultSettings();
    settings.checkpoint.every_n_tool_results = 2;
    const bundle = await buildRuntime({
      cwd: t.cwd,
      configRoot: t.configRoot,
      driver,
      settings,
      toolSetup: (h) => {
        h.register("read_file", async () => ({
          tool_name: "read_file",
          success: true,
          output: "",
        }));
      },
      registerBuiltins: false,
    });
    try {
      await bundle.runtime.prompt({ text: "go" });
      const entries = bundle.store.entries(bundle.threadId);
      const checkpoints = entries.filter((e) => e.kind === "checkpoint");
      expect(checkpoints.length).toBe(2); // tool #2 and #4
      const ids = checkpoints.map((e) => (e.payload as Record<string, unknown>).last_tool_call_id);
      expect(ids).toEqual(["tc-2", "tc-4"]);
    } finally {
      await bundle.close();
    }
  });

  it("checkpoint.enabled:false writes zero checkpoints", async () => {
    const driver = new ToolThenEndDriver([
      { id: "tc-1", name: "read_file", args: {} },
      { id: "tc-2", name: "read_file", args: {} },
    ]);
    const settings = defaultSettings();
    settings.checkpoint.enabled = false;
    const bundle = await buildRuntime({
      cwd: t.cwd,
      configRoot: t.configRoot,
      driver,
      settings,
      toolSetup: (h) => {
        h.register("read_file", async () => ({
          tool_name: "read_file",
          success: true,
          output: "",
        }));
      },
      registerBuiltins: false,
    });
    try {
      await bundle.runtime.prompt({ text: "go" });
      const entries = bundle.store.entries(bundle.threadId);
      const checkpoints = entries.filter((e) => e.kind === "checkpoint");
      expect(checkpoints.length).toBe(0);
    } finally {
      await bundle.close();
    }
  });
});

// --------------------------------------------------- T5 — queue persistence --

describe("S09 — queue persistence", () => {
  let t: Awaited<ReturnType<typeof tempRoots>>;
  beforeEach(async () => {
    t = await tempRoots();
  });
  afterEach(async () => {
    await t.clean();
  });

  it("rebuilds active steering queue on new runtime construction", async () => {
    const dbPath = join(t.configRoot, "sessions.db");
    const store = new SessionStore(dbPath);
    const bundle = await buildRuntime({
      cwd: t.cwd,
      configRoot: t.configRoot,
      driver: new EndTurnDriver(),
      store,
      dbPath,
    });

    bundle.runtime.steer("first steer");
    bundle.runtime.steer("second steer");

    // Verify SessionStore has the entries persisted.
    const entries = store.entries(bundle.threadId);
    const enqs = entries.filter((e) => e.kind === "queue_enqueue");
    expect(enqs).toHaveLength(2);

    // Verify queue_enqueue_persisted events emitted.
    const persisted = bundle.emitted.filter((e) => e.type === "queue_enqueue_persisted");
    expect(persisted).toHaveLength(2);
    expect(persisted[0]!.queue).toBe("steering");

    // Now destroy & construct a new runtime on the same thread + store.
    await bundle.close();

    const bundle2 = await buildRuntime({
      cwd: t.cwd,
      configRoot: t.configRoot,
      driver: new EndTurnDriver(),
      store,
      dbPath,
      threadId: bundle.threadId,
    });
    try {
      const snap = bundle2.runtime.queueSnapshot;
      expect(snap.steering).toHaveLength(2);
      expect(snap.steering.map((i) => i.text)).toEqual(["first steer", "second steer"]);

      // queue_update should fire during rebuild.
      const qu = bundle2.emitted.filter((e) => e.type === "queue_update");
      expect(qu.length).toBeGreaterThan(0);
      const last = qu[qu.length - 1]!;
      expect(Array.isArray(last.steering)).toBe(true);
    } finally {
      await bundle2.close();
      store.close();
    }
  });

  it("drain removes items from active queue across reload", async () => {
    const dbPath = join(t.configRoot, "sessions.db");
    const store = new SessionStore(dbPath);
    const bundle = await buildRuntime({
      cwd: t.cwd,
      configRoot: t.configRoot,
      driver: new EndTurnDriver(),
      store,
      dbPath,
    });

    bundle.runtime.steer("a");
    bundle.runtime.followUpMsg("b");
    bundle.runtime.followUpMsg("c");

    // A prompt will drain both queues before issuing the driver call.
    await bundle.runtime.prompt({ text: "go" });

    // Verify queue_drain entries were written.
    const entries = store.entries(bundle.threadId);
    const drains = entries.filter((e) => e.kind === "queue_drain");
    expect(drains.length).toBeGreaterThanOrEqual(1);

    await bundle.close();

    // Reload and confirm the queue rebuild yields empty queues.
    const bundle2 = await buildRuntime({
      cwd: t.cwd,
      configRoot: t.configRoot,
      driver: new EndTurnDriver(),
      store,
      dbPath,
      threadId: bundle.threadId,
    });
    try {
      const snap = bundle2.runtime.queueSnapshot;
      expect(snap.steering).toEqual([]);
      expect(snap.follow_up).toEqual([]);
    } finally {
      await bundle2.close();
      store.close();
    }
  });

  it("queue_durability.enabled:false reverts to in-memory only (no persistence)", async () => {
    const dbPath = join(t.configRoot, "sessions.db");
    const store = new SessionStore(dbPath);
    const settings = defaultSettings();
    settings.queue_durability.enabled = false;
    const bundle = await buildRuntime({
      cwd: t.cwd,
      configRoot: t.configRoot,
      driver: new EndTurnDriver(),
      store,
      dbPath,
      settings,
    });
    bundle.runtime.steer("hi");

    const entries = store.entries(bundle.threadId);
    const enqs = entries.filter((e) => e.kind === "queue_enqueue");
    expect(enqs).toHaveLength(0);
    expect(bundle.runtime.queueSnapshot.steering).toHaveLength(1);

    await bundle.close();

    // Construct a new runtime; queue should NOT be rebuilt (no entries to rebuild from).
    const bundle2 = await buildRuntime({
      cwd: t.cwd,
      configRoot: t.configRoot,
      driver: new EndTurnDriver(),
      store,
      dbPath,
      threadId: bundle.threadId,
      settings,
    });
    try {
      expect(bundle2.runtime.queueSnapshot.steering).toEqual([]);
    } finally {
      await bundle2.close();
      store.close();
    }
  });

  it("enqueue during active turn persists and survives reload", async () => {
    const dbPath = join(t.configRoot, "sessions.db");
    const store = new SessionStore(dbPath);
    const bundle = await buildRuntime({
      cwd: t.cwd,
      configRoot: t.configRoot,
      driver: new EndTurnDriver(),
      store,
      dbPath,
    });

    bundle.runtime.steer("pre-turn");

    // Run a turn but steer DURING the turn (by calling after prompt starts but
    // before it ends is hard in this integration; simulate by calling steer
    // after one completed turn — queue item should persist for next turn).
    await bundle.runtime.prompt({ text: "hello" });

    // Now enqueue again — should persist and survive reload.
    bundle.runtime.followUpMsg("post-turn");

    await bundle.close();

    const bundle2 = await buildRuntime({
      cwd: t.cwd,
      configRoot: t.configRoot,
      driver: new EndTurnDriver(),
      store,
      dbPath,
      threadId: bundle.threadId,
    });
    try {
      const snap = bundle2.runtime.queueSnapshot;
      expect(snap.follow_up.map((i) => i.text)).toEqual(["post-turn"]);
    } finally {
      await bundle2.close();
      store.close();
    }
  });
});
