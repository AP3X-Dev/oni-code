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
import { createRpcHandlers } from "../../src/modes/rpc.js";
import { defaultSettings } from "../../src/defaults.js";
import { resetConfigForTests } from "../../src/config.js";
import type { DriverEvent, DriverRequest, LLMStreamDriver } from "../../src/llm-driver.js";
import type { RpcContext } from "../../src/modes/rpc.js";

/**
 * v0.1.4 correctness pass — 2 findings.
 *
 * #1 Session rebinding wasn't reaching graph-node persistence. Nodes were
 *    compiled with a frozen `threadId` dep, so assistant/tool/compaction
 *    entries stayed on the original thread even after new_session/switch_session.
 * #2 Startup provider resolution ignored `--model provider/id` prefix and
 *    closed-union SUPPORTED rejected models.json providers.
 */

class ScriptedDriver implements LLMStreamDriver {
  calls: DriverRequest[] = [];
  async *stream(req: DriverRequest): AsyncIterable<DriverEvent> {
    this.calls.push({ ...req });
    yield { type: "text_delta", text: "ok" };
    yield { type: "stop", reason: "end_turn" };
  }
}

async function tempRoots(): Promise<{ cwd: string; configRoot: string; clean: () => Promise<void> }> {
  const root = await mkdtemp(join(tmpdir(), "oni-v014-"));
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

describe("Finding #1 — graph nodes follow runtime.setThreadId()", () => {
  let t: Awaited<ReturnType<typeof tempRoots>>;
  beforeEach(async () => { t = await tempRoots(); });
  afterEach(async () => { await t.clean(); });

  it("assistant message entries land on the CURRENT thread after switch_session", async () => {
    const driver = new ScriptedDriver();
    const toolHost = new ToolHost();
    registerBuiltinTools(toolHost, { cwd: t.cwd });

    const dbPath = join(t.configRoot, "sessions.db");
    const store = new SessionStore(dbPath);
    try {
      const sessionA = store.create({ cwd: t.cwd, model: "m" });
      const sessionB = store.create({ cwd: t.cwd, model: "m" });

      // Shared holder mirrors the main.ts wiring: graph reads it through
      // getThreadId, runtime writes it through onThreadIdChange.
      const threadIdState = { current: sessionA.id };

      const { compiled, checkpointer } = await compileCodingAgentGraph({
        toolHost,
        driver,
        cwd: t.cwd,
        configRoot: t.configRoot,
        modelName: "m",
        thinkingLevel: "off",
        sessionStore: store,
        threadId: sessionA.id,
        dbPath,
        getThreadId: () => threadIdState.current,
      });
      try {
        const runtime = new AgentRuntime({
          compiled: compiled as unknown as import("../../src/runtime.js").CompiledGraphLike,
          threadId: sessionA.id,
          emit: () => {},
          settings: defaultSettings(),
          skills: [],
          sessionStore: store,
          checkpointer,
          onThreadIdChange: (next) => { threadIdState.current = next; },
        });
        const ctx: RpcContext = {
          sessionStore: store,
          currentSessionId: sessionA.id,
          modelRegistry: [],
          autoCompaction: true,
          autoRetry: true,
          currentModel: null,
          currentThinking: "off",
        };
        wireRpcContext(ctx, runtime);

        // Prompt on A → assistant entry should persist on A.
        await runtime.prompt({ text: "hi A" });
        const entriesA_beforeSwitch = store.entries(sessionA.id);
        const entriesB_beforeSwitch = store.entries(sessionB.id);
        expect(entriesA_beforeSwitch.some((e) => e.payload?.role === "assistant")).toBe(true);
        expect(entriesB_beforeSwitch.some((e) => e.payload?.role === "assistant")).toBe(false);

        // Switch to B
        const handlers = createRpcHandlers();
        await handlers.switch_session({ session_id: sessionB.id }, ctx);
        expect(runtime.threadId).toBe(sessionB.id);
        expect(threadIdState.current).toBe(sessionB.id);

        // Prompt on B → assistant entry must land on B, not A.
        await runtime.prompt({ text: "hi B" });

        const entriesB = store.entries(sessionB.id);
        const assistantOnB = entriesB.filter((e) => e.payload?.role === "assistant");
        expect(assistantOnB.length).toBeGreaterThan(0);

        // A must NOT have gained a new assistant entry from the second prompt.
        const entriesA = store.entries(sessionA.id);
        const assistantOnA = entriesA.filter((e) => e.payload?.role === "assistant");
        expect(assistantOnA.length).toBe(1); // same as before the switch
      } finally {
        checkpointer.close();
      }
    } finally {
      store.close();
    }
  });
});

describe("Finding #2 — --model provider prefix picks the driver default", () => {
  let t: Awaited<ReturnType<typeof tempRoots>>;
  beforeEach(async () => {
    t = await tempRoots();
    resetConfigForTests({});
  });
  afterEach(async () => {
    await t.clean();
    resetConfigForTests({});
  });

  it("--model openai/gpt-4o makes openai the default provider (anthropic key not required)", async () => {
    // Supply only OPENAI_API_KEY — if the startup resolver still defaults
    // to anthropic, this test would error with 'No API key configured for
    // anthropic'. Passing means --model prefix drove provider selection.
    resetConfigForTests({ OPENAI_API_KEY: "sk-test-openai" });

    const { io, stderr } = writeIO();
    let graphError: unknown = undefined;
    try {
      await run(
        ["-p", "hello", "--model", "openai/gpt-4o"],
        io,
        { cwd: t.cwd, configRoot: t.configRoot },
      );
    } catch (e) {
      // A real OpenAI SDK call with a fake key will throw 401 — that's
      // proof the driver reached OpenAI. We only care that the
      // anthropic-key path did NOT fire.
      graphError = e;
    }
    expect(stderr.join("")).not.toMatch(/No API key configured for anthropic/);
    // If we hit an error, it should be from OpenAI (not a missing-key one).
    if (graphError) {
      const msg = String((graphError as Error).message ?? graphError);
      expect(msg).not.toMatch(/No API key configured/);
    }
  });

  it("models.json custom provider is accepted as the default when credentials are available", async () => {
    await writeFile(
      join(t.configRoot, "models.json"),
      JSON.stringify({
        providers: {
          my_local: {
            api: "openai",
            baseUrl: "http://localhost:11434/v1",
            apiKey: "MY_LOCAL_KEY",
            models: [{ id: "llama-3" }],
          },
        },
      }),
      "utf8",
    );
    resetConfigForTests({ MY_LOCAL_KEY: "fake-local-key" });

    const { io, stderr } = writeIO();
    await run(
      ["-p", "hi", "--model", "my_local/llama-3"],
      io,
      { cwd: t.cwd, configRoot: t.configRoot },
    );
    // Must NOT say "unknown provider" or "No API key configured for anthropic".
    expect(stderr.join("")).not.toMatch(/unknown provider/);
    expect(stderr.join("")).not.toMatch(/No API key configured for anthropic/);
  });

  it("unknown provider in --model prefix produces a clear error", async () => {
    const { io, stderr } = writeIO();
    const exit = await run(
      ["-p", "hi", "--model", "nonesuch/whatever"],
      io,
      { cwd: t.cwd, configRoot: t.configRoot },
    );
    expect(exit).toBe(2);
    expect(stderr.join("")).toMatch(/unknown provider "nonesuch"/);
  });
});
