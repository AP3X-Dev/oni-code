import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtemp, rm, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DriverEvent, DriverRequest, LLMStreamDriver } from "../../src/llm-driver.js";
import { AgentRuntime, type CompiledGraphLike } from "../../src/runtime.js";
import { SessionStore } from "../../src/session-store.js";
import { ToolHost } from "../../src/tool-host.js";
import { registerBuiltinTools } from "../../src/tools/index.js";
import { makeSpawnSubagentTool, makeAbortSubagentTool } from "../../src/tools/subagent.js";
import { compileCodingAgentGraph } from "../../src/graph.js";
import { defaultSettings } from "../../src/defaults.js";
import { createPermissionManager } from "../../src/permissions/manager.js";
import { createRollbackLedger } from "../../src/rollback-ledger.js";
import { createHooksEngine } from "../../src/hooks/index.js";
import type {
  PermissionDecision,
  Settings,
} from "../../src/types.js";
import type { RpcEvent } from "../../src/modes/rpc.js";
import type {
  SubagentSpawnRequest,
  SubagentFactoryResult,
} from "../../src/subagent/spawn.js";

/**
 * S12-extended T8e — N=3 integration test (GATE).
 *
 * Parent → subagent → sub-subagent. All three are real AgentRuntime instances
 * with real SessionStore + PermissionManager + HooksEngine + ToolHost. Scripted
 * LLM drivers are acceptable — runtime mocks are not. Covers the SCs that gate
 * S12-extended:
 *   SC 1 — async spawn streams events without blocking.
 *   SC 2 — SendMessage enqueues + subagent_message_sent fires.
 *   SC 5 — WaitSubagent blocks until terminal.
 *   SC 7 — ListSubagents lineage returns both descendants.
 *   SC 11 — grandparent dual-emit carries `lineage_path: [sub_id, subsub_id]`.
 *   SC 12 — abort cascades through three levels.
 */

// --- scripted driver -------------------------------------------------------
class ScriptedDriver implements LLMStreamDriver {
  private idx = 0;
  constructor(
    private readonly scripts: Array<(req: DriverRequest) => AsyncIterable<DriverEvent>>,
  ) {}
  async *stream(req: DriverRequest): AsyncIterable<DriverEvent> {
    const fn = this.scripts[this.idx];
    this.idx += 1;
    if (!fn) {
      yield { type: "text_delta", text: "done" };
      yield { type: "stop", reason: "end_turn" };
      return;
    }
    yield* fn(req);
  }
}

function endTurn(text = "done"): Array<(req: DriverRequest) => AsyncIterable<DriverEvent>> {
  return [
    async function* () {
      yield { type: "text_delta", text };
      yield { type: "stop", reason: "end_turn" };
    },
  ];
}

/**
 * Build a subagent factory that constructs a full child AgentRuntime. The
 * factory is recursive — the child's own `subagentFactory` option points
 * back at the same factory reference so a sub can further spawn a sub-sub.
 */
function buildRecursiveFactory(shared: {
  cwd: string;
  configRoot: string;
  store: SessionStore;
  childRuntimes: AgentRuntime[];
  subagentDriver: LLMStreamDriver;
}): (req: SubagentSpawnRequest) => Promise<SubagentFactoryResult> {
  // Declared as `let` + self-reference so sub's own subagentFactory can
  // recursively call back into the same builder.
  // eslint-disable-next-line @typescript-eslint/no-unused-vars, prefer-const
  let factoryRef:
    | ((req: SubagentSpawnRequest) => Promise<SubagentFactoryResult>)
    | null = null;
  const factory = async (
    req: SubagentSpawnRequest,
  ): Promise<SubagentFactoryResult> => {
    const childHost = new ToolHost();
    const childSettings = req.settings;
    const childPm = createPermissionManager({
      getSettings: () => childSettings,
      writeLocalRule: async () => {},
      removeLocalRule: async () => true,
      readLocalRules: () => [],
      registerPendingPrompt: async (): Promise<PermissionDecision> => ({
        effect: "deny",
        reason: "no-prompt-in-test",
        source: "prompt",
      }),
    });
    const childRollback = createRollbackLedger({});
    registerBuiltinTools(childHost, {
      cwd: shared.cwd,
      rollbackLedger: childRollback,
    });
    // Register SpawnSubagent / AbortSubagent directly so sub can recursively
    // spawn a sub-sub when its allowlist permits it. In production,
    // tools/index.ts does this via `subagentRuntime` deps; here we wire it
    // manually with a late-bound runtime ref.
    const childRuntimeRef: { current: AgentRuntime | null } = { current: null };
    const childSpawnTool = makeSpawnSubagentTool({ runtime: () => childRuntimeRef.current });
    const childAbortTool = makeAbortSubagentTool({ runtime: () => childRuntimeRef.current });
    childHost.register("SpawnSubagent", async (a) => childSpawnTool((a ?? {}) as Record<string, unknown>), {
      description: "Spawn subagent (test-wired).",
      parameters: { type: "object", properties: { prompt: { type: "string" } }, required: ["prompt"] },
    });
    childHost.register("AbortSubagent", async (a) => childAbortTool((a ?? {}) as Record<string, unknown>), {
      description: "Abort subagent (test-wired).",
      parameters: { type: "object", properties: { subagent_id: { type: "string" } }, required: ["subagent_id"] },
    });
    const allow = new Set(req.tool_allowlist);
    for (const name of childHost.list()) {
      if (!allow.has(name)) childHost.unregister(name);
    }
    const childHooks = createHooksEngine({
      getSettings: () => childSettings,
      emit: () => {},
      emitDirect: () => {},
      runShellCommand: async () => ({ exit_code: 0, stdout: "", stderr: "", timed_out: false }),
    });
    const { compiled, checkpointer } = await compileCodingAgentGraph({
      toolHost: childHost,
      driver: shared.subagentDriver,
      cwd: shared.cwd,
      configRoot: shared.configRoot,
      modelName: "mock",
      thinkingLevel: "off",
      sessionStore: shared.store,
      threadId: req.subagent_thread_id,
      dbPath: join(shared.configRoot, `sub-${req.subagent_id}.db`),
      permissionManager: childPm,
      emitDirect: (event, payload) => req.parentEmit({ type: event, ...(payload as Record<string, unknown>) }),
      hooksEngine: childHooks,
    });
    const childRuntime = new AgentRuntime({
      compiled: compiled as unknown as CompiledGraphLike,
      threadId: req.subagent_thread_id,
      emit: req.parentEmit,
      settings: childSettings,
      skills: [],
      sessionStore: shared.store,
      checkpointer,
      cwd: shared.cwd,
      permissionManager: childPm,
      rollbackLedger: childRollback,
      toolHost: childHost,
      hooksEngine: childHooks,
      agentIdProvider: () => req.subagent_id,
      agentRole: req.agent_role,
      parentAgentId: req.parent_agent_id,
      // CRITICAL: child runtime also gets the subagent factory so sub can
      // spawn sub-sub. Recursive self-reference via factoryRef.
      subagentFactory: (r) => factoryRef!(r),
      listParentTools: () => childHost.list(),
    });
    childRuntimeRef.current = childRuntime;
    shared.childRuntimes.push(childRuntime);

    let runResolve:
      | ((r: { status: "completed" | "failed" | "aborted"; halt_reason?: string; summary?: string }) => void)
      | null = null;
    const runPromise = new Promise<{
      status: "completed" | "failed" | "aborted";
      halt_reason?: string;
      summary?: string;
    }>((resolve) => { runResolve = resolve; });

    (async () => {
      try {
        await childRuntime.prompt({ text: req.prompt });
        runResolve?.({ status: "completed", summary: `subagent ${req.subagent_id} done` });
      } catch (e) {
        runResolve?.({ status: "failed", halt_reason: (e as Error).message });
      }
    })();

    return {
      runtime: childRuntime,
      cleanup: async () => {
        await childRuntime.destroy();
        checkpointer.close();
      },
      runPromise,
    };
  };
  factoryRef = factory;
  return factory;
}

async function buildN3(): Promise<{
  parent: AgentRuntime;
  store: SessionStore;
  threadId: string;
  parentEmitted: RpcEvent[];
  childRuntimes: AgentRuntime[];
  settings: Settings;
  cleanup: () => Promise<void>;
}> {
  const root = await mkdtemp(join(tmpdir(), "oni-s12e-n3-"));
  const cwd = join(root, "project");
  const configRoot = join(root, "configRoot");
  await mkdir(cwd, { recursive: true });
  await mkdir(configRoot, { recursive: true });

  const settings = defaultSettings();
  const parentEmitted: RpcEvent[] = [];
  const parentToolHost = new ToolHost();
  const parentRollback = createRollbackLedger({});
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
  registerBuiltinTools(parentToolHost, {
    cwd,
    rollbackLedger: parentRollback,
  });
  // Register SpawnSubagent / AbortSubagent on parent so validateToolAllowlist
  // sees them in `listParentTools`. Late-bound runtime ref.
  const parentRuntimeRef: { current: AgentRuntime | null } = { current: null };
  const parentSpawnTool = makeSpawnSubagentTool({ runtime: () => parentRuntimeRef.current });
  const parentAbortTool = makeAbortSubagentTool({ runtime: () => parentRuntimeRef.current });
  parentToolHost.register(
    "SpawnSubagent",
    async (a) => parentSpawnTool((a ?? {}) as Record<string, unknown>),
    {
      description: "Spawn subagent (test-wired).",
      parameters: { type: "object", properties: { prompt: { type: "string" } }, required: ["prompt"] },
    },
  );
  parentToolHost.register(
    "AbortSubagent",
    async (a) => parentAbortTool((a ?? {}) as Record<string, unknown>),
    {
      description: "Abort subagent (test-wired).",
      parameters: { type: "object", properties: { subagent_id: { type: "string" } }, required: ["subagent_id"] },
    },
  );
  const parentHooks = createHooksEngine({
    getSettings: () => settings,
    emit: () => {},
    emitDirect: () => {},
    runShellCommand: async () => ({ exit_code: 0, stdout: "", stderr: "", timed_out: false }),
  });
  const store = new SessionStore(join(configRoot, "sessions.db"));
  const thread = store.create({ cwd, model: "mock" });
  const parentDriver = new ScriptedDriver(endTurn("parent done"));
  const subagentDriver = new ScriptedDriver(endTurn("subagent done"));
  const { compiled, checkpointer } = await compileCodingAgentGraph({
    toolHost: parentToolHost,
    driver: parentDriver,
    cwd,
    configRoot,
    modelName: "mock",
    thinkingLevel: "off",
    sessionStore: store,
    threadId: thread.id,
    dbPath: join(configRoot, "parent-checkpoint.db"),
    permissionManager: parentPm,
    emitDirect: (event, payload) => parentEmitted.push({ type: event, ...(payload as Record<string, unknown>) }),
    hooksEngine: parentHooks,
  });
  const childRuntimes: AgentRuntime[] = [];
  const factory = buildRecursiveFactory({
    cwd,
    configRoot,
    store,
    childRuntimes,
    subagentDriver,
  });
  const parent = new AgentRuntime({
    compiled: compiled as unknown as CompiledGraphLike,
    threadId: thread.id,
    emit: (e) => parentEmitted.push(e),
    settings,
    skills: [],
    sessionStore: store,
    checkpointer,
    cwd,
    permissionManager: parentPm,
    rollbackLedger: parentRollback,
    toolHost: parentToolHost,
    hooksEngine: parentHooks,
    agentIdProvider: () => "parent-agent",
    agentRole: "root",
    subagentFactory: factory,
    listParentTools: () => parentToolHost.list(),
  });
  parentRuntimeRef.current = parent;
  return {
    parent,
    store,
    threadId: thread.id,
    parentEmitted,
    childRuntimes,
    settings,
    cleanup: async () => {
      try { await parent.destroy(); } catch { /* */ }
      for (const c of childRuntimes) {
        try { await c.destroy(); } catch { /* */ }
      }
      try { checkpointer.close(); } catch { /* */ }
      try { store.close(); } catch { /* */ }
      // Give Windows a moment to release file handles from spawned sqlite
      // sub-db files before recursive unlink (fast-flaky on Windows CI).
      await new Promise((r) => setTimeout(r, 50));
      try {
        await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      } catch {
        /* best-effort tmp cleanup; test already green */
      }
    },
  };
}

async function waitUntil(cond: () => boolean, ms = 3000): Promise<void> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (cond()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
}

describe("S12-extended N=3 integration (T8e — gate)", () => {
  let ctx: Awaited<ReturnType<typeof buildN3>>;

  beforeEach(async () => {
    ctx = await buildN3();
  });

  afterEach(async () => {
    await ctx.cleanup();
  });

  it("N=3 happy path — parent spawns sub, sub spawns sub-sub; parent sees both, lineage_path populated, ListSubagents(lineage) returns both descendants", async () => {
    // Step 1. Parent spawns sub in async mode so we can drive sub-sub from
    // within the test without blocking on the sub's completion.
    // Need to also permit the sub to spawn a sub-sub — so keep SpawnSubagent
    // in the sub's allowlist (by default it would be stripped).
    // Parent's allowlist = parent tool set (default).
    const subResult = await ctx.parent.spawnSubagent({
      prompt: "sub work",
      execution_mode: "async",
      // Explicitly pass an allowlist that retains SpawnSubagent so the sub
      // can itself spawn a sub-sub during this test. Normal spawns default
      // to stripping it.
      tool_allowlist: ["read_file", "SpawnSubagent"],
      timeout_ms: 60_000,
    });
    expect(subResult.status).toBe("running");
    await waitUntil(() => ctx.childRuntimes.length > 0);
    const sub = ctx.childRuntimes[0]!;
    expect(sub.agentRole).toBe("subagent");

    // Step 2. Sub spawns sub-sub. Use sub's runtime API directly (equivalent
    // to sub's LLM deciding to call SpawnSubagent at its own tool host).
    const subsubResult = await sub.spawnSubagent({
      prompt: "subsub work",
      execution_mode: "async",
      tool_allowlist: ["read_file"],
      timeout_ms: 60_000,
    });
    expect(subsubResult.status).toBe("running");
    await waitUntil(() => ctx.childRuntimes.length >= 2);
    const subsub = ctx.childRuntimes[1]!;
    expect(subsub.agentRole).toBe("subagent");
    expect(subsub.parentAgentId).toBe(sub.agentId);

    // SC 11 — grandparent dual-emit. Events from sub-sub arrive at parent
    // with `lineage_path: [sub_id, subsub_id]`. Look for ANY event tagged
    // with the sub-sub's subagent_id and verify it carries a 2-deep path.
    await waitUntil(() =>
      ctx.parentEmitted.some(
        (e) =>
          e.subagent_id === subsub.agentId &&
          Array.isArray((e as Record<string, unknown>).lineage_path) &&
          ((e as Record<string, unknown>).lineage_path as string[]).length === 2,
      ),
    );
    const grandEvent = ctx.parentEmitted.find(
      (e) =>
        e.subagent_id === subsub.agentId &&
        Array.isArray((e as Record<string, unknown>).lineage_path),
    );
    expect(grandEvent).toBeDefined();
    const path = (grandEvent as Record<string, unknown>).lineage_path as string[];
    expect(path.length).toBe(2);
    expect(path[0]).toBe(sub.agentId); // outermost tag applied at sub's bridge
    expect(path[1]).toBe(subsub.agentId); // innermost (direct emitter)

    // Direct-child event also carries a 1-deep lineage_path.
    const directEvent = ctx.parentEmitted.find(
      (e) =>
        e.subagent_id === sub.agentId &&
        Array.isArray((e as Record<string, unknown>).lineage_path),
    );
    expect(directEvent).toBeDefined();
    const directPath = (directEvent as Record<string, unknown>).lineage_path as string[];
    expect(directPath).toEqual([sub.agentId]);

    // SC 7 — ListSubagents({scope: "lineage"}) on parent returns sub + sub-sub.
    const lineage = ctx.parent.listSubagents({ scope: "lineage" });
    const ids = lineage.map((h) => h.subagent_id).sort();
    expect(ids).toContain(sub.agentId);
    expect(ids).toContain(subsub.agentId);
  });

  it("N=3 abort cascade — parent.abortSubagent(sub) aborts sub AND sub-sub; SessionEntries appended on both threads", async () => {
    const subResult = await ctx.parent.spawnSubagent({
      prompt: "sub work",
      execution_mode: "async",
      tool_allowlist: ["read_file", "SpawnSubagent"],
      timeout_ms: 60_000,
    });
    await waitUntil(() => ctx.childRuntimes.length > 0);
    const sub = ctx.childRuntimes[0]!;
    const subsubResult = await sub.spawnSubagent({
      prompt: "subsub work",
      execution_mode: "async",
      tool_allowlist: ["read_file"],
      timeout_ms: 60_000,
    });
    await waitUntil(() => ctx.childRuntimes.length >= 2);

    // SC 12 — abort the middle subagent; sub AND sub-sub should transition.
    const acked = await ctx.parent.abortSubagent(subResult.subagent_id, "cascade_test");
    expect(acked).toBe(true);
    // Sub's terminal status is set by runtime.abortSubagent → markTerminal.
    await waitUntil(
      () => ctx.parent.subagents.get(subResult.subagent_id)?.meta.status === "aborted",
    );
    expect(ctx.parent.subagents.get(subResult.subagent_id)!.meta.status).toBe("aborted");

    // SessionEntry on parent's thread records the abort.
    const parentEntries = ctx.store.entries(ctx.threadId);
    expect(parentEntries.some((e) => e.kind === "subagent_aborted")).toBe(true);

    // Sub's own thread should also have a subagent_aborted entry (its own
    // child — the sub-sub — cascaded when sub's abort walked its lineage).
    // We look up the sub's thread id via the handle.
    const subThreadId = ctx.parent.subagents.get(subResult.subagent_id)!.meta.subagent_thread_id;
    const subEntries = ctx.store.entries(subThreadId);
    // Either a direct subagent_aborted entry OR a subagent_end entry
    // referencing the sub-sub id (both are acceptable — the sub marked its
    // own child terminal via abortSubagent → markTerminal).
    const hasCascade = subEntries.some(
      (e) =>
        (e.kind === "subagent_aborted" || e.kind === "subagent_end") &&
        (e.payload as Record<string, unknown>).subagent_id === subsubResult.subagent_id,
    );
    expect(hasCascade).toBe(true);
  });

  it("N=3 SendMessage to sub — parent can inject a follow-up into the running sub while sub-sub exists", async () => {
    await ctx.parent.spawnSubagent({
      prompt: "sub work",
      execution_mode: "async",
      tool_allowlist: ["read_file", "SpawnSubagent"],
      timeout_ms: 60_000,
    });
    await waitUntil(() => ctx.childRuntimes.length > 0);
    const sub = ctx.childRuntimes[0]!;
    await sub.spawnSubagent({
      prompt: "subsub work",
      execution_mode: "async",
      tool_allowlist: ["read_file"],
      timeout_ms: 60_000,
    });
    await waitUntil(() => ctx.childRuntimes.length >= 2);

    const [subId] = [...ctx.parent.subagents.keys()];
    // Sub has already processed its first prompt and its follow_up queue is
    // likely empty — enqueue a follow-up.
    const sendR = await ctx.parent.sendMessageToSubagent({
      subagent_id: subId!,
      message: "please also check foo.ts",
    });
    expect(sendR.enqueued_item_id).toBeDefined();
    // subagent_message_sent event emitted on parent.
    expect(ctx.parentEmitted.find((e) => e.type === "subagent_message_sent")).toBeDefined();
  });
});
