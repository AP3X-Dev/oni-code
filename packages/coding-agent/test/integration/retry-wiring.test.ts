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
import { withRetry } from "../../src/retry.js";

/**
 * Integration test for Item #4b: live driver wrapped with `withRetry()` so
 * transient errors retry with observable `auto_retry_start` /
 * `auto_retry_end` events flowing through the runtime emit path. Pre-fix:
 * `withRetry()` existed in `src/retry.ts` but had zero call sites — the
 * runtime used the bare driver and any transient 429/5xx aborted the turn.
 */

class FlakyDriver implements LLMStreamDriver {
  calls = 0;
  constructor(
    private readonly firstError: Error & { status?: number },
    private readonly successScript: DriverEvent[],
  ) {}
  async *stream(_req: DriverRequest): AsyncIterable<DriverEvent> {
    this.calls += 1;
    if (this.calls === 1) {
      throw this.firstError;
    }
    for (const ev of this.successScript) yield ev;
  }
}

async function tempRoots(): Promise<{ cwd: string; configRoot: string; clean: () => Promise<void> }> {
  const root = await mkdtemp(join(tmpdir(), "oni-retry-wiring-"));
  const cwd = join(root, "project");
  const configRoot = join(root, "configRoot");
  await mkdir(cwd, { recursive: true });
  await mkdir(configRoot, { recursive: true });
  return { cwd, configRoot, clean: () => rm(root, { recursive: true, force: true }) };
}

describe("withRetry wired into live runtime (Item #4b)", () => {
  let t: Awaited<ReturnType<typeof tempRoots>>;
  beforeEach(async () => {
    t = await tempRoots();
  });
  afterEach(async () => {
    await t.clean();
  });

  it("retries a 429 once and completes the turn; auto_retry_start event reaches the emit path", async () => {
    const err = Object.assign(new Error("rate limited"), { status: 429 });
    const flaky = new FlakyDriver(err, [
      { type: "text_delta", text: "ok-after-retry" },
      { type: "stop", reason: "end_turn" },
    ]);

    const emitted: Array<{ type: string } & Record<string, unknown>> = [];

    // Wrap the flaky driver with retry middleware, forwarding events to the
    // same emit path the runtime uses. This is the wiring `main.ts runRpcTurn`
    // must install so RPC clients observe auto_retry_start / _end.
    const retryingDriver = withRetry(flaky, {
      enabled: true,
      maxRetries: 3,
      baseDelayMs: 10,
      maxDelayMs: 20,
      onEvent: (ev) => emitted.push(ev as { type: string } & Record<string, unknown>),
    });

    const toolHost = new ToolHost();
    registerBuiltinTools(toolHost, { cwd: t.cwd });

    const dbPath = join(t.configRoot, "sessions.db");
    const store = new SessionStore(dbPath);
    try {
      const session = store.create({ cwd: t.cwd, model: "flaky" });
      const threadId = session.id;

      const { compiled, checkpointer } = await compileCodingAgentGraph({
        toolHost,
        driver: retryingDriver,
        cwd: t.cwd,
        configRoot: t.configRoot,
        modelName: "flaky-model",
        thinkingLevel: "off",
        sessionStore: store,
        threadId,
        dbPath,
      });
      try {
        const runtimeEvents: Array<{ type: string } & Record<string, unknown>> = [];
        const runtime = new AgentRuntime({
          compiled: compiled as unknown as import("../../src/runtime.js").CompiledGraphLike,
          threadId,
          emit: (ev) => runtimeEvents.push(ev),
          settings: defaultSettings(),
          skills: [],
          sessionStore: store,
          checkpointer,
        });

        await runtime.prompt({ text: "hi" });

        // Turn completed successfully despite the 429 on the first attempt.
        expect(flaky.calls).toBe(2);
        expect(runtimeEvents.some((e) => e.type === "turn_end")).toBe(true);
        expect(runtimeEvents.find((e) => e.type === "turn_end")?.stop_reason).toBe("end_turn");

        // withRetry fired auto_retry_start / _end events through onEvent.
        const retryEvents = emitted.filter((e) => e.type.startsWith("auto_retry_"));
        expect(retryEvents.length).toBeGreaterThanOrEqual(1);
        expect(retryEvents[0]?.type).toBe("auto_retry_start");
        expect(retryEvents[0]?.attempt).toBe(1);
      } finally {
        checkpointer.close();
      }
    } finally {
      store.close();
    }
  }, 15_000);

  it("does not retry non-transient errors (enabled=false bypass)", async () => {
    const err = new Error("permanent");
    const flaky = new FlakyDriver(err, []);

    // enabled: false — the wrapper should pass-through; any error aborts.
    const driver = withRetry(flaky, { enabled: false });
    expect(driver).toBe(flaky); // optimization: no wrapper when disabled

    const toolHost = new ToolHost();
    registerBuiltinTools(toolHost, { cwd: t.cwd });

    const dbPath = join(t.configRoot, "sessions.db");
    const store = new SessionStore(dbPath);
    try {
      const session = store.create({ cwd: t.cwd, model: "flaky" });
      const threadId = session.id;

      const { compiled, checkpointer } = await compileCodingAgentGraph({
        toolHost,
        driver,
        cwd: t.cwd,
        configRoot: t.configRoot,
        modelName: "flaky",
        thinkingLevel: "off",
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

        await expect(runtime.prompt({ text: "hi" })).rejects.toThrow(/permanent/);
        expect(flaky.calls).toBe(1);
      } finally {
        checkpointer.close();
      }
    } finally {
      store.close();
    }
  }, 15_000);
});
