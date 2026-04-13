import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtemp, rm, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { McpBridge } from "../../src/mcp/bridge.js";
import { DeferredToolRegistry } from "../../src/tools/deferred-registry.js";
import { SessionStore } from "../../src/session-store.js";
import { ToolHost } from "../../src/tool-host.js";
import { registerBuiltinTools } from "../../src/tools/index.js";
import { createRollbackLedger } from "../../src/rollback-ledger.js";
import { createPermissionManager } from "../../src/permissions/manager.js";
import { createHooksEngine } from "../../src/hooks/index.js";
import { createSubagentFactory } from "../../src/subagent/factory.js";
import { defaultSettings } from "../../src/defaults.js";
import type { DriverEvent, DriverRequest, LLMStreamDriver } from "../../src/llm-driver.js";
import type { PermissionDecision } from "../../src/types.js";
import type { SubagentSpawnRequest } from "../../src/subagent/spawn.js";

/**
 * Slice E — live-path integration for multi-runtime MCP pooling.
 *
 * Exercises the REAL `createSubagentFactory` (not the hand-rolled
 * test harness in `test/subagent/integration-n2.test.ts`). A single
 * parent `McpBridge` is connected to one fixture subprocess; the
 * factory is invoked twice to produce two subagent runtimes. Each
 * child ends up with its own `DeferredToolRegistry` populated via
 * `parentBridge.view()`; all three (parent + two children) route to
 * the same underlying subprocess.
 *
 * Covers SC-1..SC-4 from the PRP at the factory boundary.
 */

const __dirname = dirname(fileURLToPath(import.meta.url));
const MOCK_PATH = join(__dirname, "..", "mcp", "mock-server.mjs");
const NODE = process.execPath;

class NoopDriver implements LLMStreamDriver {
  async *stream(_req: DriverRequest): AsyncIterable<DriverEvent> {
    yield { type: "text_delta", text: "noop" };
    yield { type: "stop", reason: "end_turn" };
  }
}

async function buildCtx() {
  const root = await mkdtemp(join(tmpdir(), "oni-sE-pool-"));
  const cwd = join(root, "project");
  const configRoot = join(root, "configRoot");
  await mkdir(cwd, { recursive: true });
  await mkdir(configRoot, { recursive: true });

  const settings = defaultSettings();
  const parentToolHost = new ToolHost();
  const parentRollback = createRollbackLedger({});
  registerBuiltinTools(parentToolHost, { cwd, rollbackLedger: parentRollback });
  const parentPm = createPermissionManager({
    getSettings: () => settings,
    writeLocalRule: async () => {},
    removeLocalRule: async () => true,
    readLocalRules: () => [],
    registerPendingPrompt: async (): Promise<PermissionDecision> => ({
      effect: "deny",
      reason: "no-prompt-in-test",
      source: "prompt",
    }),
  });
  const parentHooks = createHooksEngine({
    getSettings: () => settings,
    emit: () => {},
    emitDirect: () => {},
    runShellCommand: async () => ({ exit_code: 0, stdout: "", stderr: "", timed_out: false }),
  });
  const store = new SessionStore(join(configRoot, "sessions.db"));
  const thread = store.create({ cwd, model: "mock" });

  const parentDeferred = new DeferredToolRegistry();
  const parentBridge = new McpBridge(parentDeferred);
  await parentBridge.connect({
    id: "shared",
    command: NODE,
    args: [MOCK_PATH],
    env: { MOCK_MODE: "normal" },
  });

  return {
    root,
    cwd,
    configRoot,
    settings,
    store,
    thread,
    parentBridge,
    parentDeferred,
    parentToolHost,
    parentRollback,
    parentPm,
    parentHooks,
    cleanup: async () => {
      await parentBridge.close();
      store.close();
      await rm(root, { recursive: true, force: true });
    },
  };
}

function spawnReq(
  idx: number,
  parentAgentId: string,
  parentThreadId: string,
  settings: ReturnType<typeof defaultSettings>,
  emitted: Array<Record<string, unknown>>,
): SubagentSpawnRequest {
  return {
    subagent_id: `child-${idx}`,
    subagent_thread_id: `${parentThreadId}:child-${idx}`,
    parent_agent_id: parentAgentId,
    parent_thread_id: parentThreadId,
    agent_role: "subagent",
    execution_mode: "sync",
    settings,
    tool_allowlist: [],
    permission_rules_patch: [],
    permission_mode: settings.permissions.default_mode,
    prompt: "noop",
    parentEmit: (e) => emitted.push(e as unknown as Record<string, unknown>),
  };
}

describe("Slice E — multi-runtime MCP pooling (integration)", () => {
  let ctx: Awaited<ReturnType<typeof buildCtx>>;

  beforeEach(async () => {
    ctx = await buildCtx();
  });

  afterEach(async () => {
    await ctx.cleanup();
  });

  it("SC-1: parent + 2 subagents invoke the shared MCP tool via a single subprocess", async () => {
    const factory = createSubagentFactory({
      cwd: ctx.cwd,
      configRoot: ctx.configRoot,
      dbPath: join(ctx.configRoot, "checkpoints.db"),
      parentToolHost: ctx.parentToolHost,
      parentPermissionManager: ctx.parentPm,
      parentHooksEngine: ctx.parentHooks,
      driver: new NoopDriver(),
      sessionStore: ctx.store,
      parentMcpBridge: ctx.parentBridge,
    });
    const parentEmitted: Array<Record<string, unknown>> = [];

    const a = await factory(spawnReq(1, "parent", ctx.thread.id, ctx.settings, parentEmitted));
    const b = await factory(spawnReq(2, "parent", ctx.thread.id, ctx.settings, parentEmitted));
    await a.runPromise;
    await b.runPromise;

    // Each child has its own deferredTools registry with the forwarded tool.
    const childA = a.runtime.deferredTools!;
    const childB = b.runtime.deferredTools!;
    expect(childA).not.toBe(childB);
    expect(childA.has("mcp_shared_echo")).toBe(true);
    expect(childB.has("mcp_shared_echo")).toBe(true);

    // Parent's own subprocess has exactly one server; no N-duplication.
    expect(ctx.parentBridge.listServers()).toEqual([{ id: "shared", tool_count: 1 }]);

    // Parent + both children all round-trip the echo tool.
    const parentHandler = ctx.parentDeferred.get("mcp_shared_echo")!.handler;
    const aHandler = childA.get("mcp_shared_echo")!.handler;
    const bHandler = childB.get("mcp_shared_echo")!.handler;
    const [p, ra, rb] = await Promise.all([
      parentHandler({ text: "p" }, {}),
      aHandler({ text: "a" }, {}),
      bHandler({ text: "b" }, {}),
    ]);
    expect(p.success && ra.success && rb.success).toBe(true);
    expect(p.output).toBe("echoed:p");
    expect(ra.output).toBe("echoed:a");
    expect(rb.output).toBe("echoed:b");

    await a.cleanup();
    await b.cleanup();
  }, 30_000);

  it("SC-2 + SC-3: subagent cleanup leaves parent subprocess intact; parent disconnect disables child handlers", async () => {
    const factory = createSubagentFactory({
      cwd: ctx.cwd,
      configRoot: ctx.configRoot,
      dbPath: join(ctx.configRoot, "checkpoints.db"),
      parentToolHost: ctx.parentToolHost,
      parentPermissionManager: ctx.parentPm,
      parentHooksEngine: ctx.parentHooks,
      driver: new NoopDriver(),
      sessionStore: ctx.store,
      parentMcpBridge: ctx.parentBridge,
    });
    const parentEmitted: Array<Record<string, unknown>> = [];

    const child = await factory(spawnReq(1, "parent", ctx.thread.id, ctx.settings, parentEmitted));
    await child.runPromise;
    const childHandler = child.runtime.deferredTools!.get("mcp_shared_echo")!.handler;

    // SC-2: cleanup() drops the child's view entries; parent stays up.
    await child.cleanup();
    expect(child.runtime.deferredTools!.has("mcp_shared_echo")).toBe(false);
    expect(ctx.parentDeferred.has("mcp_shared_echo")).toBe(true);
    const stillAlive = await ctx.parentDeferred.get("mcp_shared_echo")!.handler({ text: "ok" }, {});
    expect(stillAlive.success).toBe(true);

    // SC-3: after parent.disconnect, the stashed child handler surfaces EMCP_DISCONNECTED.
    // Re-run a spawn so we have a fresh child handler closure to test.
    const child2 = await factory(spawnReq(2, "parent", ctx.thread.id, ctx.settings, parentEmitted));
    await child2.runPromise;
    const child2Handler = child2.runtime.deferredTools!.get("mcp_shared_echo")!.handler;
    const preDisconnect = await child2Handler({ text: "pre" }, {});
    expect(preDisconnect.success).toBe(true);
    await ctx.parentBridge.disconnect("shared");
    const postDisconnect = await child2Handler({ text: "post" }, {});
    expect(postDisconnect.success).toBe(false);
    expect(postDisconnect.error).toContain("EMCP_DISCONNECTED: shared");

    void childHandler;
    await child2.cleanup();
  }, 30_000);

  it("SC-4: childMcpPermissionCheck denies a subagent MCP call without touching the parent", async () => {
    const denied: Array<{ server_id: string; tool: string }> = [];
    const factory = createSubagentFactory({
      cwd: ctx.cwd,
      configRoot: ctx.configRoot,
      dbPath: join(ctx.configRoot, "checkpoints.db"),
      parentToolHost: ctx.parentToolHost,
      parentPermissionManager: ctx.parentPm,
      parentHooksEngine: ctx.parentHooks,
      driver: new NoopDriver(),
      sessionStore: ctx.store,
      parentMcpBridge: ctx.parentBridge,
      childMcpPermissionCheck: ({ server_id, tool }) => {
        denied.push({ server_id, tool });
        return false;
      },
    });
    const parentEmitted: Array<Record<string, unknown>> = [];

    const child = await factory(spawnReq(1, "parent", ctx.thread.id, ctx.settings, parentEmitted));
    await child.runPromise;
    const handler = child.runtime.deferredTools!.get("mcp_shared_echo")!.handler;
    const result = await handler({ text: "blocked" }, {});
    expect(result.success).toBe(false);
    expect(result.error).toContain("EMCP_PERMISSION_DENIED: shared/echo");
    expect(denied).toEqual([{ server_id: "shared", tool: "echo" }]);

    // Parent's own call path is untouched by the child permission gate.
    const parentResult = await ctx.parentDeferred.get("mcp_shared_echo")!.handler({ text: "ok" }, {});
    expect(parentResult.success).toBe(true);
    expect(parentResult.output).toBe("echoed:ok");

    await child.cleanup();
  }, 30_000);
});
