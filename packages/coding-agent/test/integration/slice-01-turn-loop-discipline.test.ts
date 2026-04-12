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
import { createLoopDetector } from "../../src/loop-detector.js";
import type { Settings } from "../../src/types.js";

/**
 * S01 integration tests — turn-cap, divergence detection, read-only exemption,
 * concurrent runtimes (swarm-native N=2 floor), turn_end.stop_reason mapping,
 * and .oni/settings.json override plumbing.
 *
 * These drive `AgentRuntime` directly with scripted drivers. No provider
 * network. Real SessionStore on disk. Real compiled graph.
 */

// Emits the same tool call on every turn — used for divergence detection.
class RepeatingDriver implements LLMStreamDriver {
  calls = 0;
  constructor(private readonly tool: { name: string; args: Record<string, unknown> }) {}
  async *stream(_req: DriverRequest): AsyncIterable<DriverEvent> {
    this.calls += 1;
    yield {
      type: "tool_call",
      id: `t-${this.calls}`,
      name: this.tool.name,
      args: this.tool.args,
    };
    yield { type: "stop", reason: "tool_use" };
  }
}

// Emits a NEW tool call every turn — never converges, so the runtime must
// halt on turn_cap instead of loop_detected.
class DivergentDriver implements LLMStreamDriver {
  calls = 0;
  async *stream(_req: DriverRequest): AsyncIterable<DriverEvent> {
    this.calls += 1;
    yield {
      type: "tool_call",
      id: `t-${this.calls}`,
      name: "bash",
      args: { cmd: `echo iter-${this.calls}` },
    };
    yield { type: "stop", reason: "tool_use" };
  }
}

async function tempRoots(): Promise<{ cwd: string; configRoot: string; clean: () => Promise<void> }> {
  const root = await mkdtemp(join(tmpdir(), "oni-s01-"));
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
  agentIdProvider?: () => string;
}): Promise<RuntimeBundle> {
  const toolHost = new ToolHost();
  registerBuiltinTools(toolHost, { cwd: opts.cwd });

  const dbPath = join(opts.configRoot, "sessions.db");
  const store = new SessionStore(dbPath);
  const session = store.create({ cwd: opts.cwd, model: "mock" });
  const threadId = session.id;
  const settings = opts.settings ?? defaultSettings();

  const loopDetector = createLoopDetector({
    windowSize: settings.loop.dedup_window,
    repeatThreshold: 3,
    readOnlyTools: new Set(settings.loop.read_only_tools),
  });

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
    loopDetector,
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
    loopDetector,
    ...(opts.agentIdProvider ? { agentIdProvider: opts.agentIdProvider } : {}),
  });

  return {
    runtime,
    emitted,
    store,
    threadId,
    close: async () => {
      checkpointer.close();
      store.close();
    },
  };
}

describe("S01 — turn loop discipline", () => {
  let t: Awaited<ReturnType<typeof tempRoots>>;
  beforeEach(async () => {
    t = await tempRoots();
  });
  afterEach(async () => {
    await t.clean();
  });

  it("halts on divergence when same non-read-only tool is repeated past threshold", async () => {
    // bash is not in read_only_tools. 3 identical calls within window => repeated=true.
    const driver = new RepeatingDriver({ name: "bash", args: { cmd: "ls" } });
    const bundle = await buildRuntime({ cwd: t.cwd, configRoot: t.configRoot, driver });
    try {
      await bundle.runtime.prompt({ text: "go" });

      const halt = bundle.emitted.find((e) => e.type === "turn_halted");
      expect(halt, "expected a turn_halted event").toBeDefined();
      expect(halt?.reason).toBe("loop_detected");
      expect(halt?.agent_id).toBe(bundle.runtime.agentId);
      expect(halt?.agent_role).toBe("root");
      const detail = halt?.detail as { tool?: string; hash?: string };
      expect(detail?.tool).toBe("bash");
      expect(typeof detail?.hash).toBe("string");

      // Session entry of kind `halt` persisted.
      const entries = bundle.store.entries(bundle.threadId);
      const haltEntry = entries.find((e) => e.kind === "halt");
      expect(haltEntry, "expected a halt session entry").toBeDefined();
      expect(haltEntry?.payload.reason).toBe("loop_detected");
      expect(haltEntry?.payload.agent_id).toBe(bundle.runtime.agentId);

      // turn_end.stop_reason must be "halted".
      const turnEnd = [...bundle.emitted].reverse().find((e) => e.type === "turn_end");
      expect(turnEnd?.stop_reason).toBe("halted");
    } finally {
      await bundle.close();
    }
  });

  it("halts on turn_cap when driver never stops requesting tools", async () => {
    // Lower cap so the test runs fast. Each llm_call increments turn_count;
    // on nextCount > max the halt fires BEFORE driver.stream is invoked.
    const settings = defaultSettings();
    settings.loop.max_turns_by_role.root = 3;

    const driver = new DivergentDriver();
    const bundle = await buildRuntime({ cwd: t.cwd, configRoot: t.configRoot, driver, settings });
    try {
      await bundle.runtime.prompt({ text: "go" });

      const halt = bundle.emitted.find((e) => e.type === "turn_halted");
      expect(halt, "expected a turn_halted event").toBeDefined();
      expect(halt?.reason).toBe("turn_cap");
      const detail = halt?.detail as { max?: number; role?: string };
      expect(detail?.max).toBe(3);
      expect(detail?.role).toBe("root");

      // Driver was called at most `max` times (3) — cap fires on the 4th
      // entry before the stream runs.
      expect(driver.calls).toBeLessThanOrEqual(3);

      const entries = bundle.store.entries(bundle.threadId);
      const haltEntry = entries.find((e) => e.kind === "halt");
      expect(haltEntry, "expected a halt session entry").toBeDefined();
      expect(haltEntry?.payload.reason).toBe("turn_cap");

      const turnEnd = [...bundle.emitted].reverse().find((e) => e.type === "turn_end");
      expect(turnEnd?.stop_reason).toBe("halted");
    } finally {
      await bundle.close();
    }
  });

  it("read-only tools repeated many times do NOT halt the turn", async () => {
    // Script: 10 identical read_file calls, then a final answer.
    const script: DriverEvent[][] = [];
    for (let i = 0; i < 10; i++) {
      script.push([
        { type: "tool_call", id: `t-${i}`, name: "read_file", args: { path: "/tmp/x" } },
        { type: "stop", reason: "tool_use" },
      ]);
    }
    script.push([
      { type: "text_delta", text: "done" },
      { type: "stop", reason: "end_turn" },
    ]);
    let turn = 0;
    const driver: LLMStreamDriver = {
      async *stream(_req: DriverRequest) {
        const s = script[turn++] ?? [];
        for (const ev of s) yield ev;
      },
    };
    const bundle = await buildRuntime({ cwd: t.cwd, configRoot: t.configRoot, driver });
    try {
      await bundle.runtime.prompt({ text: "go" });
      const halt = bundle.emitted.find((e) => e.type === "turn_halted");
      expect(halt, "read-only tools must not trigger divergence halt").toBeUndefined();

      // The final turn_end must report end_turn, not halted.
      const turnEnd = [...bundle.emitted].reverse().find((e) => e.type === "turn_end");
      expect(turnEnd?.stop_reason).toBe("end_turn");
    } finally {
      await bundle.close();
    }
  });

  it("two concurrent AgentRuntimes attribute halt events + entries to their own agent_id", async () => {
    // Runtime A uses agentIdProvider=() => "agent-a"; B uses "agent-b".
    // Each gets its own driver that loops, its own session store/db, and
    // its own LoopDetector. We run both prompts concurrently and assert no
    // cross-contamination.
    const tA = await tempRoots();
    const tB = await tempRoots();
    try {
      const driverA = new RepeatingDriver({ name: "bash", args: { cmd: "a" } });
      const driverB = new RepeatingDriver({ name: "bash", args: { cmd: "b" } });
      const bundleA = await buildRuntime({
        cwd: tA.cwd,
        configRoot: tA.configRoot,
        driver: driverA,
        agentIdProvider: () => "agent-a",
      });
      const bundleB = await buildRuntime({
        cwd: tB.cwd,
        configRoot: tB.configRoot,
        driver: driverB,
        agentIdProvider: () => "agent-b",
      });

      try {
        await Promise.all([
          bundleA.runtime.prompt({ text: "go" }),
          bundleB.runtime.prompt({ text: "go" }),
        ]);

        const haltA = bundleA.emitted.find((e) => e.type === "turn_halted");
        const haltB = bundleB.emitted.find((e) => e.type === "turn_halted");
        expect(haltA?.agent_id).toBe("agent-a");
        expect(haltB?.agent_id).toBe("agent-b");

        // Neither runtime's session store contains the other runtime's halt.
        const entriesA = bundleA.store.entries(bundleA.threadId).filter((e) => e.kind === "halt");
        const entriesB = bundleB.store.entries(bundleB.threadId).filter((e) => e.kind === "halt");
        expect(entriesA.length).toBe(1);
        expect(entriesB.length).toBe(1);
        expect(entriesA[0]?.payload.agent_id).toBe("agent-a");
        expect(entriesB[0]?.payload.agent_id).toBe("agent-b");
      } finally {
        await bundleA.close();
        await bundleB.close();
      }
    } finally {
      await tA.clean();
      await tB.clean();
    }
  });

  it("turn_cap halt produces turn_end.stop_reason=halted on the same turn", async () => {
    const settings = defaultSettings();
    settings.loop.max_turns_by_role.root = 1;
    const driver = new DivergentDriver();
    const bundle = await buildRuntime({ cwd: t.cwd, configRoot: t.configRoot, driver, settings });
    try {
      await bundle.runtime.prompt({ text: "go" });
      // Ordering: turn_halted must precede the final turn_end.
      const ixHalt = bundle.emitted.findIndex((e) => e.type === "turn_halted");
      const ixEnd = bundle.emitted.map((e) => e.type).lastIndexOf("turn_end");
      expect(ixHalt).toBeGreaterThanOrEqual(0);
      expect(ixEnd).toBeGreaterThan(ixHalt);
      expect(bundle.emitted[ixEnd]?.stop_reason).toBe("halted");
    } finally {
      await bundle.close();
    }
  });

  it("partial loop settings override leaves siblings intact (.oni/settings.json semantics)", async () => {
    // Simulate a user who wrote only `loop.max_turns_by_role.root=2` to
    // .oni/settings.json. We deep-merge onto defaults ourselves and verify
    // both the cap AND the untouched defaults behave correctly.
    const { deepMergeSettings } = await import("../../src/settings.js");
    const base = defaultSettings();
    const merged = deepMergeSettings(base, {
      loop: { max_turns_by_role: { root: 2 } },
    } as unknown as Partial<Settings>);

    expect(merged.loop.max_turns_by_role.root).toBe(2);
    expect(merged.loop.max_turns_by_role.subagent).toBe(40);
    expect(merged.loop.dedup_window).toBe(6);
    expect(merged.loop.read_only_tools.length).toBeGreaterThan(0);

    const driver = new DivergentDriver();
    const bundle = await buildRuntime({
      cwd: t.cwd,
      configRoot: t.configRoot,
      driver,
      settings: merged,
    });
    try {
      await bundle.runtime.prompt({ text: "go" });
      const halt = bundle.emitted.find((e) => e.type === "turn_halted");
      expect(halt?.reason).toBe("turn_cap");
      const detail = halt?.detail as { max?: number };
      expect(detail?.max).toBe(2);
    } finally {
      await bundle.close();
    }
  });
});
