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

/**
 * Integration test for Item #3: RPC-style `set_model` / `set_thinking_level`
 * commands must affect execution, not just mutate context. Pre-fix the graph
 * was compiled once with a hardcoded model/thinking-level and nodes read
 * those deps directly — `set_*` was a no-op on the next turn.
 *
 * Strategy: drive `AgentRuntime` directly with capturing driver + model/thinking
 * thunks that switch values between turns. Assert the DriverRequest reflects
 * the updated values on turn 2.
 */

class CapturingDriver implements LLMStreamDriver {
  captured: DriverRequest[] = [];
  constructor(private readonly scripts: readonly DriverEvent[][]) {}
  async *stream(req: DriverRequest): AsyncIterable<DriverEvent> {
    this.captured.push({ ...req, messages: [...req.messages] });
    const script = this.scripts[this.captured.length - 1] ?? [];
    for (const ev of script) yield ev;
  }
}

async function tempRoots(): Promise<{ cwd: string; configRoot: string; clean: () => Promise<void> }> {
  const root = await mkdtemp(join(tmpdir(), "oni-rpc-controls-"));
  const cwd = join(root, "project");
  const configRoot = join(root, "configRoot");
  await mkdir(cwd, { recursive: true });
  await mkdir(configRoot, { recursive: true });
  return { cwd, configRoot, clean: () => rm(root, { recursive: true, force: true }) };
}

describe("RPC set_model / set_thinking_level affect execution (Item #3)", () => {
  let t: Awaited<ReturnType<typeof tempRoots>>;
  beforeEach(async () => {
    t = await tempRoots();
  });
  afterEach(async () => {
    await t.clean();
  });

  it("AgentRuntime injects current model + thinking level on every turn (changes propagate)", async () => {
    const driver = new CapturingDriver([
      [
        { type: "text_delta", text: "ok1" },
        { type: "stop", reason: "end_turn" },
      ],
      [
        { type: "text_delta", text: "ok2" },
        { type: "stop", reason: "end_turn" },
      ],
    ]);

    const toolHost = new ToolHost();
    registerBuiltinTools(toolHost, { cwd: t.cwd });

    const dbPath = join(t.configRoot, "sessions.db");
    const store = new SessionStore(dbPath);
    try {
      const session = store.create({ cwd: t.cwd, model: "dynamic" });
      const threadId = session.id;

      const { compiled, checkpointer } = await compileCodingAgentGraph({
        toolHost,
        driver,
        cwd: t.cwd,
        configRoot: t.configRoot,
        modelName: "initial-compile-model",
        thinkingLevel: "off",
        sessionStore: store,
        threadId,
        dbPath,
      });
      try {
        let currentModel = "anthropic/claude-3-5-sonnet";
        let currentThinking: "off" | "low" | "medium" | "high" | "minimal" | "xhigh" = "low";

        const emitted: unknown[] = [];
        const runtime = new AgentRuntime({
          compiled: compiled as unknown as import("../../src/runtime.js").CompiledGraphLike,
          threadId,
          emit: (e) => emitted.push(e),
          settings: defaultSettings(),
          skills: [],
          sessionStore: store,
          checkpointer,
          getModel: () => currentModel,
          getThinking: () => currentThinking,
        });

        // Turn 1 — use sonnet + low thinking.
        await runtime.prompt({ text: "hello" });

        // Simulate `set_model` + `set_thinking_level` between turns.
        currentModel = "openai/gpt-4o";
        currentThinking = "high";

        // Turn 2 — the new values must reach the driver request.
        await runtime.prompt({ text: "again" });

        expect(driver.captured).toHaveLength(2);
        expect(driver.captured[0]!.model).toBe("anthropic/claude-3-5-sonnet");
        expect(driver.captured[0]!.thinking).toBe("low");
        expect(driver.captured[1]!.model).toBe("openai/gpt-4o");
        expect(driver.captured[1]!.thinking).toBe("high");
      } finally {
        checkpointer.close();
      }
    } finally {
      store.close();
    }
  });

  it("falls back to graph-compile-time model/thinking when thunks are not supplied", async () => {
    const driver = new CapturingDriver([
      [
        { type: "text_delta", text: "ok" },
        { type: "stop", reason: "end_turn" },
      ],
    ]);

    const toolHost = new ToolHost();
    registerBuiltinTools(toolHost, { cwd: t.cwd });

    const dbPath = join(t.configRoot, "sessions.db");
    const store = new SessionStore(dbPath);
    try {
      const session = store.create({ cwd: t.cwd, model: "static" });
      const threadId = session.id;

      const { compiled, checkpointer } = await compileCodingAgentGraph({
        toolHost,
        driver,
        cwd: t.cwd,
        configRoot: t.configRoot,
        modelName: "baked-in-model",
        thinkingLevel: "medium",
        sessionStore: store,
        threadId,
        dbPath,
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
        });

        await runtime.prompt({ text: "hi" });

        expect(driver.captured).toHaveLength(1);
        expect(driver.captured[0]!.model).toBe("baked-in-model");
        expect(driver.captured[0]!.thinking).toBe("medium");
      } finally {
        checkpointer.close();
      }
    } finally {
      store.close();
    }
  });
});
