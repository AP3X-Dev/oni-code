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
 * Integration test for Item #4c: `runtime.abort()` must cancel the upstream
 * driver stream, not just stop local event forwarding. Pre-fix, llm-call
 * never supplied a `signal` to `driver.stream()` — the model call kept
 * running after abort() and only the runtime's emit loop stopped.
 *
 * A SlowDriver captures the DriverRequest so we can assert the signal was
 * supplied, and blocks in a pending-promise until its signal aborts.
 */

class SlowDriver implements LLMStreamDriver {
  capturedSignal: AbortSignal | null = null;
  wasAborted = false;
  constructor() {}
  async *stream(req: DriverRequest): AsyncIterable<DriverEvent> {
    this.capturedSignal = req.signal ?? null;
    if (!req.signal) {
      throw new Error("SlowDriver expected a signal — llm-call did not thread one");
    }
    // Yield one token immediately so message_start fires.
    yield { type: "text_delta", text: "start" };
    // Block until abort fires.
    await new Promise<void>((resolve) => {
      if (req.signal!.aborted) return resolve();
      req.signal!.addEventListener("abort", () => resolve(), { once: true });
    });
    this.wasAborted = true;
    // Emit a stop so the consumer loop terminates cleanly (real drivers
    // would throw here; we resolve because the test is orchestrating).
    yield { type: "stop", reason: "end_turn" };
  }
}

async function tempRoots(): Promise<{ cwd: string; configRoot: string; clean: () => Promise<void> }> {
  const root = await mkdtemp(join(tmpdir(), "oni-abort-llm-"));
  const cwd = join(root, "project");
  const configRoot = join(root, "configRoot");
  await mkdir(cwd, { recursive: true });
  await mkdir(configRoot, { recursive: true });
  return { cwd, configRoot, clean: () => rm(root, { recursive: true, force: true }) };
}

describe("AbortSignal threaded into driver.stream() (Item #4c)", () => {
  let t: Awaited<ReturnType<typeof tempRoots>>;
  beforeEach(async () => {
    t = await tempRoots();
  });
  afterEach(async () => {
    await t.clean();
  });

  it("runtime.abort() cancels an in-flight driver stream via DriverRequest.signal", async () => {
    const driver = new SlowDriver();

    const toolHost = new ToolHost();
    registerBuiltinTools(toolHost, { cwd: t.cwd });

    const dbPath = join(t.configRoot, "sessions.db");
    const store = new SessionStore(dbPath);
    try {
      const session = store.create({ cwd: t.cwd, model: "slow" });
      const threadId = session.id;

      const signalRef: { signal: AbortSignal | undefined } = { signal: undefined };
      const { compiled, checkpointer } = await compileCodingAgentGraph({
        toolHost,
        driver,
        cwd: t.cwd,
        configRoot: t.configRoot,
        modelName: "slow-model",
        thinkingLevel: "off",
        sessionStore: store,
        threadId,
        dbPath,
        signalRef,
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
          signalRef,
        });

        // Kick off the turn in the background; abort after 100ms.
        const turnPromise = runtime.prompt({ text: "hi" });
        await new Promise((r) => setTimeout(r, 100));
        runtime.abort();
        await turnPromise;

        expect(driver.capturedSignal, "driver should have received an AbortSignal").not.toBeNull();
        expect(driver.wasAborted, "abort() should have flipped signal.aborted").toBe(true);
      } finally {
        checkpointer.close();
      }
    } finally {
      store.close();
    }
  }, 15_000);

  it("normal (non-aborted) turn still completes and the signal is never fired", async () => {
    // Regression guard: threading signal must not break normal completion.
    class FastDriver implements LLMStreamDriver {
      capturedSignal: AbortSignal | null = null;
      async *stream(req: DriverRequest): AsyncIterable<DriverEvent> {
        this.capturedSignal = req.signal ?? null;
        yield { type: "text_delta", text: "hello" };
        yield { type: "stop", reason: "end_turn" };
      }
    }
    const driver = new FastDriver();

    const toolHost = new ToolHost();
    registerBuiltinTools(toolHost, { cwd: t.cwd });

    const dbPath = join(t.configRoot, "sessions.db");
    const store = new SessionStore(dbPath);
    try {
      const session = store.create({ cwd: t.cwd, model: "fast" });
      const threadId = session.id;

      const signalRef: { signal: AbortSignal | undefined } = { signal: undefined };
      const { compiled, checkpointer } = await compileCodingAgentGraph({
        toolHost,
        driver,
        cwd: t.cwd,
        configRoot: t.configRoot,
        modelName: "fast",
        thinkingLevel: "off",
        sessionStore: store,
        threadId,
        dbPath,
        signalRef,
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
          signalRef,
        });
        await runtime.prompt({ text: "hi" });

        expect(driver.capturedSignal).not.toBeNull();
        expect(driver.capturedSignal?.aborted).toBe(false);
      } finally {
        checkpointer.close();
      }
    } finally {
      store.close();
    }
  }, 15_000);
});
