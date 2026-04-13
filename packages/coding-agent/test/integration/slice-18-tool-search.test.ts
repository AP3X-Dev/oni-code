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
import { createRollbackLedger } from "../../src/rollback-ledger.js";
import { createBackgroundBashRegistry } from "../../src/tools/background-bash-registry.js";
import { createRpcHandlers, type RpcContext } from "../../src/modes/rpc.js";
import { wireRpcContext } from "../../src/runtime.js";
import { DeferredToolRegistry } from "../../src/tools/deferred-registry.js";

/**
 * S18 integration — live path.
 * 1. Register a deferred tool. `toolHost.asSchema()` excludes it.
 * 2. Call `tool_search` RPC. Schema is returned + the tool is promoted onto
 *    the live host.
 * 3. Subsequent `toolHost.asSchema()` includes the promoted tool; calling
 *    the tool via ToolHost.dispatch executes the original handler.
 */

class ScriptedDriver implements LLMStreamDriver {
  async *stream(_req: DriverRequest): AsyncIterable<DriverEvent> {
    yield { type: "text_delta", text: "ready" };
    yield { type: "stop", reason: "end_turn" };
  }
}

async function tempRoots() {
  const root = await mkdtemp(join(tmpdir(), "oni-s18-"));
  const cwd = join(root, "project");
  const configRoot = join(root, "configRoot");
  await mkdir(cwd, { recursive: true });
  await mkdir(configRoot, { recursive: true });
  return { cwd, configRoot, clean: () => rm(root, { recursive: true, force: true }) };
}

async function buildRuntime(opts: { cwd: string; configRoot: string }) {
  const settings = defaultSettings();
  const rollbackLedger = createRollbackLedger({
    maxBytesPerFile: settings.edit.max_ledger_bytes_per_file,
  });
  const bashRegistry = createBackgroundBashRegistry({
    maxOutputBytes: settings.bash.max_output_bytes,
    tempDir: tmpdir(),
    finishedRetentionSec: settings.bash.finished_task_retention_sec,
    preserveTempOnKill: settings.bash.preserve_temp_on_kill,
    killGraceMs: settings.bash.kill_grace_ms,
    emit: () => {},
  });
  const toolHost = new ToolHost();
  const { bashController } = registerBuiltinTools(toolHost, {
    cwd: opts.cwd,
    rollbackLedger,
    bashRegistry,
  });
  const dbPath = join(opts.configRoot, "sessions.db");
  const store = new SessionStore(dbPath);
  const session = store.create({ cwd: opts.cwd, model: "mock" });
  const threadId = session.id;
  const loopDetector = createLoopDetector({
    windowSize: settings.loop.dedup_window,
    repeatThreshold: 3,
    readOnlyTools: new Set(settings.loop.read_only_tools),
  });
  const driver = new ScriptedDriver();
  const { compiled, checkpointer } = await compileCodingAgentGraph({
    toolHost,
    driver,
    cwd: opts.cwd,
    configRoot: opts.configRoot,
    modelName: "mock",
    thinkingLevel: "off",
    sessionStore: store,
    threadId,
    dbPath,
    loopDetector,
    rollbackLedger,
    bashController,
  });
  const deferredTools = new DeferredToolRegistry();
  const runtime = new AgentRuntime({
    compiled: compiled as unknown as import("../../src/runtime.js").CompiledGraphLike,
    threadId,
    emit: () => {},
    settings,
    skills: [],
    sessionStore: store,
    checkpointer,
    loopDetector,
    rollbackLedger,
    cwd: opts.cwd,
    bashRegistry,
    toolHost,
    deferredTools,
  });
  return {
    runtime,
    toolHost,
    deferredTools,
    store,
    threadId,
    close: async () => {
      await runtime.destroy();
      checkpointer.close();
      store.close();
    },
  };
}

describe("S18 — ToolSearch / deferred tools (live path)", () => {
  let t: Awaited<ReturnType<typeof tempRoots>>;
  beforeEach(async () => {
    t = await tempRoots();
  });
  afterEach(async () => {
    await t.clean();
  });

  it("deferred tool is absent from toolHost schema before promotion", async () => {
    const bundle = await buildRuntime({ cwd: t.cwd, configRoot: t.configRoot });
    try {
      bundle.deferredTools.add({
        name: "mcp_echo",
        description: "echoes its input payload",
        parameters: { type: "object", properties: { text: { type: "string" } } },
        handler: async (args) => ({
          tool_name: "mcp_echo",
          success: true,
          output: JSON.stringify(args),
          class: "ok",
        }),
      });
      const names = bundle.toolHost.registry.asSchema().map((s) => s.function.name);
      expect(names.includes("mcp_echo")).toBe(false);
    } finally {
      await bundle.close();
    }
  });

  it("tool_search RPC returns schema + promotes onto live host", async () => {
    const bundle = await buildRuntime({ cwd: t.cwd, configRoot: t.configRoot });
    try {
      bundle.deferredTools.add({
        name: "mcp_echo",
        description: "echoes its input payload",
        parameters: { type: "object", properties: { text: { type: "string" } } },
        handler: async () => ({
          tool_name: "mcp_echo",
          success: true,
          output: "echoed",
          class: "ok",
        }),
      });
      const ctx: RpcContext = {
        sessionStore: bundle.store,
        currentSessionId: bundle.threadId,
        modelRegistry: [],
        autoCompaction: true,
        autoRetry: true,
        currentModel: null,
        currentThinking: "off",
        emitEvent: () => {},
      };
      wireRpcContext(ctx, bundle.runtime);
      const handlers = createRpcHandlers();
      const r = (await handlers.tool_search!({ query: "echoes payload" }, ctx)) as {
        tools: Array<{ name: string }>;
        promoted: string[];
      };
      expect(r.tools.map((t) => t.name)).toContain("mcp_echo");
      expect(r.promoted).toContain("mcp_echo");
      // Post-promotion: schema is visible on the live host.
      const names = bundle.toolHost.registry.asSchema().map((s) => s.function.name);
      expect(names).toContain("mcp_echo");
    } finally {
      await bundle.close();
    }
  });

  it("promoted tool is callable via ToolHost.dispatch and runs the handler", async () => {
    const bundle = await buildRuntime({ cwd: t.cwd, configRoot: t.configRoot });
    try {
      const received: unknown[] = [];
      bundle.deferredTools.add({
        name: "mcp_capture",
        description: "capture arg",
        parameters: { type: "object", properties: { x: { type: "number" } } },
        handler: async (args) => {
          received.push(args);
          return {
            tool_name: "mcp_capture",
            success: true,
            output: JSON.stringify(args),
            class: "ok",
          };
        },
      });

      const ctx: RpcContext = {
        sessionStore: bundle.store,
        currentSessionId: bundle.threadId,
        modelRegistry: [],
        autoCompaction: true,
        autoRetry: true,
        currentModel: null,
        currentThinking: "off",
        emitEvent: () => {},
      };
      wireRpcContext(ctx, bundle.runtime);
      const handlers = createRpcHandlers();
      await handlers.tool_search!({ query: "select:mcp_capture" }, ctx);

      // Call the tool via the handler on toolHost directly.
      const handler = bundle.toolHost.getHandler("mcp_capture");
      expect(handler).toBeDefined();
      const res = await handler!({ x: 7 }, {});
      expect(res.success).toBe(true);
      expect(received).toEqual([{ x: 7 }]);
    } finally {
      await bundle.close();
    }
  });

  it("tool_search without deferredTools wired → RPC throws 'not implemented'", async () => {
    // Build a runtime without deferredTools (omit from deps).
    const settings = defaultSettings();
    const rollbackLedger = createRollbackLedger({
      maxBytesPerFile: settings.edit.max_ledger_bytes_per_file,
    });
    const bashRegistry = createBackgroundBashRegistry({
      maxOutputBytes: settings.bash.max_output_bytes,
      tempDir: tmpdir(),
      finishedRetentionSec: settings.bash.finished_task_retention_sec,
      preserveTempOnKill: settings.bash.preserve_temp_on_kill,
      killGraceMs: settings.bash.kill_grace_ms,
      emit: () => {},
    });
    const toolHost = new ToolHost();
    const { bashController } = registerBuiltinTools(toolHost, {
      cwd: t.cwd,
      rollbackLedger,
      bashRegistry,
    });
    const dbPath = join(t.configRoot, "sessions.db");
    const store = new SessionStore(dbPath);
    const session = store.create({ cwd: t.cwd, model: "mock" });
    const loopDetector = createLoopDetector({
      windowSize: settings.loop.dedup_window,
      repeatThreshold: 3,
      readOnlyTools: new Set(settings.loop.read_only_tools),
    });
    const driver = new ScriptedDriver();
    const { compiled, checkpointer } = await compileCodingAgentGraph({
      toolHost,
      driver,
      cwd: t.cwd,
      configRoot: t.configRoot,
      modelName: "mock",
      thinkingLevel: "off",
      sessionStore: store,
      threadId: session.id,
      dbPath,
      loopDetector,
      rollbackLedger,
      bashController,
    });
    const runtime = new AgentRuntime({
      compiled: compiled as unknown as import("../../src/runtime.js").CompiledGraphLike,
      threadId: session.id,
      emit: () => {},
      settings,
      skills: [],
      sessionStore: store,
      checkpointer,
      loopDetector,
      rollbackLedger,
      cwd: t.cwd,
      bashRegistry,
      // Intentionally no deferredTools / toolHost on deps.
    });
    try {
      const ctx: RpcContext = {
        sessionStore: store,
        currentSessionId: session.id,
        modelRegistry: [],
        autoCompaction: true,
        autoRetry: true,
        currentModel: null,
        currentThinking: "off",
        emitEvent: () => {},
      };
      wireRpcContext(ctx, runtime);
      const handlers = createRpcHandlers();
      await expect(handlers.tool_search!({ query: "anything" }, ctx)).rejects.toThrow();
    } finally {
      await runtime.destroy();
      checkpointer.close();
      store.close();
    }
  });
});
