import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtemp, rm, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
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
import { McpBridge } from "../../src/mcp/bridge.js";

/**
 * S19-minimal integration — end-to-end MCP flow.
 *   1. Spawn an MCP mock server via McpBridge → tool discovered.
 *   2. ToolSearch({ select:"mcp_fixture_echo" }) promotes it onto live
 *      ToolHost.
 *   3. Calling the handler via ToolHost.getHandler returns content that
 *      originated from the mock subprocess.
 *   4. Disconnect the server → subsequent handler call surfaces
 *      EMCP_DISCONNECTED.
 */

const __dirname = dirname(fileURLToPath(import.meta.url));
const MOCK_PATH = join(__dirname, "..", "mcp", "mock-server.mjs");
const NODE = process.execPath;

class ScriptedDriver implements LLMStreamDriver {
  async *stream(_req: DriverRequest): AsyncIterable<DriverEvent> {
    yield { type: "text_delta", text: "ready" };
    yield { type: "stop", reason: "end_turn" };
  }
}

async function tempRoots() {
  const root = await mkdtemp(join(tmpdir(), "oni-s19-"));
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
    threadId: session.id,
    dbPath,
    loopDetector,
    rollbackLedger,
    bashController,
  });
  const deferredTools = new DeferredToolRegistry();
  const mcpBridge = new McpBridge(deferredTools);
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
    cwd: opts.cwd,
    bashRegistry,
    toolHost,
    deferredTools,
    mcpBridge,
  });
  return {
    runtime,
    toolHost,
    deferredTools,
    mcpBridge,
    store,
    threadId: session.id,
    close: async () => {
      await mcpBridge.close();
      await runtime.destroy();
      checkpointer.close();
      store.close();
    },
  };
}

describe("S19-minimal — real MCP (stdio) live path", () => {
  let t: Awaited<ReturnType<typeof tempRoots>>;
  beforeEach(async () => {
    t = await tempRoots();
  });
  afterEach(async () => {
    await t.clean();
  });

  it("connect → ToolSearch promotes → promoted handler executes on the mock subprocess", async () => {
    const bundle = await buildRuntime({ cwd: t.cwd, configRoot: t.configRoot });
    try {
      await bundle.mcpBridge.connect({
        id: "fixture",
        command: NODE,
        args: [MOCK_PATH],
        env: { MOCK_MODE: "normal" },
      });
      expect(bundle.deferredTools.has("mcp_fixture_echo")).toBe(true);
      // Before ToolSearch: not on live host.
      const schemaBefore = bundle.toolHost.registry.asSchema().map((s) => s.function.name);
      expect(schemaBefore.includes("mcp_fixture_echo")).toBe(false);

      // Drive ToolSearch via RPC.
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
      const search = (await handlers.tool_search!(
        { query: "select:mcp_fixture_echo" },
        ctx,
      )) as { tools: Array<{ name: string }>; promoted: string[] };
      expect(search.tools.map((t) => t.name)).toEqual(["mcp_fixture_echo"]);
      expect(search.promoted).toEqual(["mcp_fixture_echo"]);

      // After ToolSearch: live host has it.
      const schemaAfter = bundle.toolHost.registry.asSchema().map((s) => s.function.name);
      expect(schemaAfter.includes("mcp_fixture_echo")).toBe(true);

      // Invoke via the live host — returns mock's echoed text.
      const h = bundle.toolHost.getHandler("mcp_fixture_echo");
      expect(h).toBeDefined();
      const res = await h!({ text: "ping" }, {});
      expect(res.success).toBe(true);
      expect(res.output).toBe("echoed:ping");
    } finally {
      await bundle.close();
    }
  }, 30_000);

  it("mcp_list_servers + mcp_list_tools RPC surfaces the connected server", async () => {
    const bundle = await buildRuntime({ cwd: t.cwd, configRoot: t.configRoot });
    try {
      await bundle.mcpBridge.connect({
        id: "fixture",
        command: NODE,
        args: [MOCK_PATH],
        env: { MOCK_MODE: "normal" },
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
      const servers = (await handlers.mcp_list_servers!({}, ctx)) as {
        servers: Array<{ id: string; tool_count: number }>;
      };
      expect(servers.servers).toEqual([{ id: "fixture", tool_count: 1 }]);
      const tools = (await handlers.mcp_list_tools!({ server: "fixture" }, ctx)) as {
        tools: Array<{ name: string }>;
      };
      expect(tools.tools.map((t) => t.name)).toEqual(["echo"]);
    } finally {
      await bundle.close();
    }
  }, 30_000);

  it("disconnect → promoted handler surfaces EMCP_DISCONNECTED", async () => {
    const bundle = await buildRuntime({ cwd: t.cwd, configRoot: t.configRoot });
    try {
      await bundle.mcpBridge.connect({
        id: "fixture",
        command: NODE,
        args: [MOCK_PATH],
        env: { MOCK_MODE: "normal" },
      });
      // Promote via select: path so the deferred registry drops it and the
      // live-host handler closure is the canonical call target.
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
      await handlers.tool_search!({ query: "select:mcp_fixture_echo" }, ctx);
      const h = bundle.toolHost.getHandler("mcp_fixture_echo");
      expect(h).toBeDefined();
      await bundle.mcpBridge.disconnect("fixture");
      const res = await h!({ text: "late" }, {});
      expect(res.success).toBe(false);
      expect(res.error).toContain("EMCP_DISCONNECTED");
    } finally {
      await bundle.close();
    }
  }, 30_000);

  it("mcp_list_resources + mcp_read_resource RPCs surface server resources", async () => {
    const bundle = await buildRuntime({ cwd: t.cwd, configRoot: t.configRoot });
    try {
      await bundle.mcpBridge.connect({
        id: "fixture",
        command: NODE,
        args: [MOCK_PATH],
        env: { MOCK_MODE: "normal" },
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
      const list = (await handlers.mcp_list_resources!({ server: "fixture" }, ctx)) as {
        resources: Array<{ uri: string }>;
      };
      expect(list.resources.map((r) => r.uri)).toEqual([
        "mock://doc/intro",
        "mock://doc/readme",
      ]);
      const read = (await handlers.mcp_read_resource!(
        { server: "fixture", uri: "mock://doc/intro" },
        ctx,
      )) as { contents: Array<{ text?: string }> };
      expect(read.contents[0]!.text).toBe("body-of:mock://doc/intro");
    } finally {
      await bundle.close();
    }
  }, 30_000);

  it("mcp_list_prompts + mcp_get_prompt RPCs surface server prompts", async () => {
    const bundle = await buildRuntime({ cwd: t.cwd, configRoot: t.configRoot });
    try {
      await bundle.mcpBridge.connect({
        id: "fixture",
        command: NODE,
        args: [MOCK_PATH],
        env: { MOCK_MODE: "normal" },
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
      const list = (await handlers.mcp_list_prompts!({ server: "fixture" }, ctx)) as {
        prompts: Array<{ name: string }>;
      };
      expect(list.prompts.map((p) => p.name)).toEqual(["greet"]);
      const got = (await handlers.mcp_get_prompt!(
        { server: "fixture", name: "greet", arguments: { who: "rpc" } },
        ctx,
      )) as {
        messages: Array<{ content: { text: string } }>;
      };
      expect(got.messages[0]!.content.text).toBe("hello rpc");
    } finally {
      await bundle.close();
    }
  }, 30_000);

  it("fail-init connect leaves deferred registry empty + bridge list empty", async () => {
    const bundle = await buildRuntime({ cwd: t.cwd, configRoot: t.configRoot });
    try {
      await expect(
        bundle.mcpBridge.connect({
          id: "bad",
          command: NODE,
          args: [MOCK_PATH],
          env: { MOCK_MODE: "fail-init" },
          requestTimeoutMs: 1000,
        }),
      ).rejects.toThrow(/EMCP_CONNECT_FAILED/);
      expect(bundle.deferredTools.list()).toEqual([]);
      expect(bundle.mcpBridge.listServers()).toEqual([]);
    } finally {
      await bundle.close();
    }
  }, 30_000);
});
