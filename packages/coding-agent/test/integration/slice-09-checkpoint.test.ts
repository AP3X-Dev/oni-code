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
