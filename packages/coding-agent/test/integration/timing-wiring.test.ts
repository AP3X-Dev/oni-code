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
import { makeTimer } from "../../src/timing.js";

/**
 * Integration test for Item #8: `makeTimer()` / `ONI_TIMING` must
 * instrument live turns. Pre-fix: `makeTimer` had zero call sites — setting
 * `ONI_TIMING=1` did nothing.
 */

class FastDriver implements LLMStreamDriver {
  async *stream(_req: DriverRequest): AsyncIterable<DriverEvent> {
    yield { type: "text_delta", text: "hi" };
    yield { type: "stop", reason: "end_turn" };
  }
}

async function tempRoots(): Promise<{ cwd: string; configRoot: string; clean: () => Promise<void> }> {
  const root = await mkdtemp(join(tmpdir(), "oni-timing-"));
  const cwd = join(root, "project");
  const configRoot = join(root, "configRoot");
  await mkdir(cwd, { recursive: true });
  await mkdir(configRoot, { recursive: true });
  return { cwd, configRoot, clean: () => rm(root, { recursive: true, force: true }) };
}

describe("timer wired through runtime + graph nodes (Item #8)", () => {
  let t: Awaited<ReturnType<typeof tempRoots>>;
  beforeEach(async () => { t = await tempRoots(); });
  afterEach(async () => { await t.clean(); });

  it("emits `turn` + `llm_call` phases to the sink when enabled=true", async () => {
    let out = "";
    const sink = { write: (s: string) => void (out += s) };
    const timer = makeTimer({ sink, enabled: true });

    const driver = new FastDriver();
    const toolHost = new ToolHost();
    registerBuiltinTools(toolHost, { cwd: t.cwd });

    const dbPath = join(t.configRoot, "sessions.db");
    const store = new SessionStore(dbPath);
    try {
      const session = store.create({ cwd: t.cwd, model: "mock" });
      const threadId = session.id;

      const { compiled, checkpointer } = await compileCodingAgentGraph({
        toolHost,
        driver,
        cwd: t.cwd,
        configRoot: t.configRoot,
        modelName: "mock",
        thinkingLevel: "off",
        sessionStore: store,
        threadId,
        dbPath,
        timer,
      });
      try {
        const runtime = new AgentRuntime({
          compiled: compiled as unknown as import("../../src/runtime.js").CompiledGraphLike,
          threadId,
          emit: () => {},
          settings: defaultSettings(),
          skills: [],
          sessionStore: store,
          checkpointer,
          timer,
        });
        await runtime.prompt({ text: "hi" });
      } finally {
        checkpointer.close();
      }
    } finally {
      store.close();
    }

    // Expect both the outer turn phase and the llm-call phase to appear.
    expect(out).toMatch(/\[timing\] turn \d+ms/);
    expect(out).toMatch(/\[timing\] llm_call \d+ms/);
  });

  it("emits nothing when disabled (default)", async () => {
    let out = "";
    const sink = { write: (s: string) => void (out += s) };
    const timer = makeTimer({ sink, enabled: false });

    const driver = new FastDriver();
    const toolHost = new ToolHost();
    registerBuiltinTools(toolHost, { cwd: t.cwd });

    const dbPath = join(t.configRoot, "sessions.db");
    const store = new SessionStore(dbPath);
    try {
      const session = store.create({ cwd: t.cwd, model: "mock" });
      const threadId = session.id;
      const { compiled, checkpointer } = await compileCodingAgentGraph({
        toolHost,
        driver,
        cwd: t.cwd,
        configRoot: t.configRoot,
        modelName: "mock",
        thinkingLevel: "off",
        sessionStore: store,
        threadId,
        dbPath,
        timer,
      });
      try {
        const runtime = new AgentRuntime({
          compiled: compiled as unknown as import("../../src/runtime.js").CompiledGraphLike,
          threadId,
          emit: () => {},
          settings: defaultSettings(),
          skills: [],
          sessionStore: store,
          checkpointer,
          timer,
        });
        await runtime.prompt({ text: "hi" });
      } finally {
        checkpointer.close();
      }
    } finally {
      store.close();
    }

    expect(out).toBe("");
  });
});
