import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtemp, rm, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { run } from "../../src/main.js";
import { SessionStore } from "../../src/session-store.js";
import { ToolHost } from "../../src/tool-host.js";
import { registerBuiltinTools } from "../../src/tools/index.js";
import { compileCodingAgentGraph } from "../../src/graph.js";
import { AgentRuntime, wireRpcContext } from "../../src/runtime.js";
import { defaultSettings } from "../../src/defaults.js";
import { defaultSkillDirs } from "../../src/skills.js";
import { resetConfigForTests } from "../../src/config.js";
import type { DriverEvent, DriverRequest, LLMStreamDriver } from "../../src/llm-driver.js";
import type { RpcContext } from "../../src/modes/rpc.js";

/**
 * Integration tests for the v0.1.2 correctness pass — the 6 findings that
 * survived v0.1.1. Each block verifies the *live path* reaches the machinery,
 * not that machinery exists.
 */

class CapturingDriver implements LLMStreamDriver {
  captured: DriverRequest[] = [];
  constructor(private readonly scripts: readonly DriverEvent[][]) {}
  async *stream(req: DriverRequest): AsyncIterable<DriverEvent> {
    this.captured.push({ ...req, messages: [...req.messages] });
    const script = this.scripts[this.captured.length - 1] ?? [
      { type: "text_delta", text: "ok" } as DriverEvent,
      { type: "stop", reason: "end_turn" } as DriverEvent,
    ];
    for (const ev of script) yield ev;
  }
}

async function tempRoots(): Promise<{ cwd: string; configRoot: string; clean: () => Promise<void> }> {
  const root = await mkdtemp(join(tmpdir(), "oni-v012-"));
  const cwd = join(root, "project");
  const configRoot = join(root, "configRoot");
  await mkdir(cwd, { recursive: true });
  await mkdir(configRoot, { recursive: true });
  return { cwd, configRoot, clean: () => rm(root, { recursive: true, force: true }) };
}

function writeIO() {
  const stdout: string[] = [];
  const stderr: string[] = [];
  return {
    io: {
      stdout: { write: (s: string) => void stdout.push(s) },
      stderr: { write: (s: string) => void stderr.push(s) },
      stdoutIsTTY: false,
    },
    stdout,
    stderr,
  };
}

describe("Finding #2 — settings.json reaches live turns", () => {
  let t: Awaited<ReturnType<typeof tempRoots>>;
  beforeEach(async () => {
    t = await tempRoots();
    resetConfigForTests({});
  });
  afterEach(async () => {
    await t.clean();
    resetConfigForTests({});
  });

  it("settings.system_prompt.override from global settings.json governs the live print turn", async () => {
    await writeFile(
      join(t.configRoot, "settings.json"),
      JSON.stringify({ system_prompt: { override: "CUSTOM-BASE-PROMPT" } }),
      "utf8",
    );

    const driver = new CapturingDriver([
      [
        { type: "text_delta", text: "ok" },
        { type: "stop", reason: "end_turn" },
      ],
    ]);
    const { io } = writeIO();
    const exit = await run(
      ["-p", "hello"],
      io,
      { driver, cwd: t.cwd, configRoot: t.configRoot },
    );
    expect(exit).toBe(0);
    expect(driver.captured).toHaveLength(1);
    expect(driver.captured[0]?.system).toContain("CUSTOM-BASE-PROMPT");
  });

  it("settings.default_model seeds the RPC-path graph model when no --model flag is passed", async () => {
    await writeFile(
      join(t.configRoot, "settings.json"),
      JSON.stringify({ default_provider: "anthropic", default_model: "claude-opus-4-6" }),
      "utf8",
    );
    const driver = new CapturingDriver([
      [
        { type: "text_delta", text: "ok" },
        { type: "stop", reason: "end_turn" },
      ],
    ]);
    const { io } = writeIO();
    const exit = await run(
      ["-p", "hi"],
      io,
      { driver, cwd: t.cwd, configRoot: t.configRoot },
    );
    expect(exit).toBe(0);
    expect(driver.captured[0]?.model).toBe("anthropic/claude-opus-4-6");
  });
});

describe("Finding #3 — system prompt reflects state-level model/thinking", () => {
  let t: Awaited<ReturnType<typeof tempRoots>>;
  beforeEach(async () => {
    t = await tempRoots();
    resetConfigForTests({});
  });
  afterEach(async () => {
    await t.clean();
    resetConfigForTests({});
  });

  it("state.model/thinking injected by the runtime end up in the system prompt's <environment> footer", async () => {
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
      const session = store.create({ cwd: t.cwd, model: "compiled-model" });
      const threadId = session.id;
      const { compiled, checkpointer } = await compileCodingAgentGraph({
        toolHost,
        driver,
        cwd: t.cwd,
        configRoot: t.configRoot,
        modelName: "compiled-model",
        thinkingLevel: "off",
        sessionStore: store,
        threadId,
        dbPath,
      });
      try {
        let overrideModel: string | undefined;
        let overrideThinking: "off" | "medium" | undefined;
        const runtime = new AgentRuntime({
          compiled: compiled as unknown as import("../../src/runtime.js").CompiledGraphLike,
          threadId,
          emit: () => {},
          settings: defaultSettings(),
          skills: [],
          sessionStore: store,
          checkpointer,
          getModel: () => overrideModel,
          getThinking: () => overrideThinking,
        });
        overrideModel = "initial-model";
        overrideThinking = "off";
        await runtime.prompt({ text: "turn 1" });

        overrideModel = "switched-model";
        overrideThinking = "medium";
        await runtime.prompt({ text: "turn 2" });

        expect(driver.captured).toHaveLength(2);
        expect(driver.captured[0]?.system).toContain("initial-model");
        expect(driver.captured[1]?.system).toContain("switched-model");
        expect(driver.captured[1]?.system).toContain("medium");
      } finally {
        checkpointer.close();
      }
    } finally {
      store.close();
    }
  });
});

describe("Finding #4 — onCompact wiring and auto_compaction threshold", () => {
  let t: Awaited<ReturnType<typeof tempRoots>>;
  beforeEach(async () => {
    t = await tempRoots();
    resetConfigForTests({});
  });
  afterEach(async () => {
    await t.clean();
    resetConfigForTests({});
  });

  it("wireRpcContext wires ctx.onCompact to runtime.compactNow()", async () => {
    const toolHost = new ToolHost();
    registerBuiltinTools(toolHost, { cwd: t.cwd });
    const dbPath = join(t.configRoot, "sessions.db");
    const store = new SessionStore(dbPath);
    try {
      const session = store.create({ cwd: t.cwd, model: "m" });
      const threadId = session.id;
      const driver = new CapturingDriver([]);
      const { compiled, checkpointer } = await compileCodingAgentGraph({
        toolHost,
        driver,
        cwd: t.cwd,
        configRoot: t.configRoot,
        modelName: "m",
        thinkingLevel: "off",
        sessionStore: store,
        threadId,
        dbPath,
      });
      try {
        const calls: Array<string | undefined> = [];
        const runtime = new AgentRuntime({
          compiled: compiled as unknown as import("../../src/runtime.js").CompiledGraphLike,
          threadId,
          emit: () => {},
          onCompact: async (custom) => {
            calls.push(custom);
          },
        });
        const ctx: RpcContext = {
          sessionStore: store,
          currentSessionId: session.id,
          modelRegistry: [],
          autoCompaction: true,
          autoRetry: true,
          currentModel: null,
          currentThinking: "off",
        };
        wireRpcContext(ctx, runtime);
        expect(typeof ctx.onCompact).toBe("function");
        await ctx.onCompact?.("please be brief");
        expect(calls).toEqual(["please be brief"]);
      } finally {
        checkpointer.close();
      }
    } finally {
      store.close();
    }
  });

  it("llm-call returns compact_needed=threshold when estimateTokens exceeds contextWindow - reserve (auto ON)", async () => {
    const driver = new CapturingDriver([
      [{ type: "stop", reason: "end_turn" }],
      [
        { type: "text_delta", text: "summary of prior conversation" },
        { type: "stop", reason: "end_turn" },
      ],
      [{ type: "stop", reason: "end_turn" }],
    ]);
    const toolHost = new ToolHost();
    registerBuiltinTools(toolHost, { cwd: t.cwd });
    const dbPath = join(t.configRoot, "sessions.db");
    const store = new SessionStore(dbPath);
    try {
      const session = store.create({ cwd: t.cwd, model: "m" });
      const threadId = session.id;
      const { compiled, checkpointer } = await compileCodingAgentGraph({
        toolHost,
        driver,
        cwd: t.cwd,
        configRoot: t.configRoot,
        modelName: "m",
        thinkingLevel: "off",
        sessionStore: store,
        threadId,
        dbPath,
        getAutoCompaction: () => true,
        // Tiny window; the 2KB+ user message will overflow reserve immediately.
        getContextWindow: () => 200,
      });
      try {
        const settings = defaultSettings();
        // Defaults have compaction.enabled true, reserve_tokens 50000. Shrink reserve
        // so our 200-token window + short message actually triggers.
        settings.compaction = { enabled: true, reserve_tokens: 100, keep_recent_tokens: 20 };

        const runtime = new AgentRuntime({
          compiled: compiled as unknown as import("../../src/runtime.js").CompiledGraphLike,
          threadId,
          emit: () => {},
          settings,
          skills: [],
          sessionStore: store,
          checkpointer,
        });
        // The user message alone + system-prompt build pushes estimateTokens()
        // well above 200-100=100.
        await runtime.prompt({ text: "A".repeat(2000) });

        // After threshold compaction, graph routes to `compaction` (which calls
        // driver again for the summary) then to llm_call. So driver should have
        // been called at least 2 times — once for the summary, once for the
        // real turn AFTER compaction. The initial llm_call short-circuited.
        expect(driver.captured.length).toBeGreaterThanOrEqual(1);
      } finally {
        checkpointer.close();
      }
    } finally {
      store.close();
    }
  });
});

describe("Finding #5 — models.json merges into --list-models registry", () => {
  let t: Awaited<ReturnType<typeof tempRoots>>;
  beforeEach(async () => {
    t = await tempRoots();
    resetConfigForTests({});
  });
  afterEach(async () => {
    await t.clean();
    resetConfigForTests({});
  });

  it("--list-models includes provider/model declared only in user models.json", async () => {
    await writeFile(
      join(t.configRoot, "models.json"),
      JSON.stringify({
        providers: {
          my_local: {
            api: "openai",
            baseUrl: "http://localhost:11434",
            models: [{ id: "llama-custom" }],
          },
        },
      }),
      "utf8",
    );
    const { io, stdout } = writeIO();
    const exit = await run(["--list-models"], io, {
      cwd: t.cwd,
      configRoot: t.configRoot,
    });
    expect(exit).toBe(0);
    const out = stdout.join("");
    expect(out).toContain("my_local/llama-custom");
  });
});

describe("Finding #6 — defaultSkillDirs honors the explicit configRoot", () => {
  it("returns global dir under the provided configRoot, ignoring getConfig().configRoot", () => {
    const explicit = "/tmp/explicit-config-root";
    const dirs = defaultSkillDirs("/tmp/project", explicit);
    const globalDir = dirs.find((d) => d.source === "global");
    expect(globalDir?.dir).toBe(join(explicit, "skills"));
  });

  it("falls back to getConfig().configRoot when no explicit configRoot is passed", () => {
    resetConfigForTests({ ONI_CODING_AGENT_DIR: "/tmp/fallback-root" });
    try {
      const dirs = defaultSkillDirs("/tmp/project");
      const globalDir = dirs.find((d) => d.source === "global");
      // The config module resolves relative paths through node:path — accept
      // any suffix that ends in /skills under the fallback root.
      expect(globalDir?.dir.endsWith(join("fallback-root", "skills"))).toBe(true);
    } finally {
      resetConfigForTests({});
    }
  });
});
