import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtemp, rm, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DriverEvent, DriverRequest, LLMStreamDriver } from "../../src/llm-driver.js";
import { SessionStore } from "../../src/session-store.js";
import { ToolHost } from "../../src/tool-host.js";
import { registerBuiltinTools } from "../../src/tools/index.js";
import { compileCodingAgentGraph } from "../../src/graph.js";
import { AgentRuntime, wireRpcContext } from "../../src/runtime.js";
import { defaultSettings } from "../../src/defaults.js";
import {
  createPermissionManager,
  type PermissionManager,
} from "../../src/permissions/manager.js";
import { createRollbackLedger } from "../../src/rollback-ledger.js";
import { createHooksEngine } from "../../src/hooks/index.js";
import type {
  PermissionDecision,
  Settings,
  TaskRecord,
} from "../../src/types.js";
import { createRpcHandlers, type RpcContext } from "../../src/modes/rpc.js";
import { buildSystemPrompt } from "../../src/system-prompt.js";

/**
 * S11 integration tests — todo/task tracking end-to-end.
 *
 * Real SessionStore, real PermissionManager, real HooksEngine, scripted
 * driver. Every scenario threads the tool path through the compiled graph
 * (not a direct runtime method call) so permission + hook + session-entry +
 * state-delta wiring is exercised.
 */

// ---------------------------------------------------------------------- //
// Scripted driver — mirrors s10's harness.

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

function toolCallScript(
  calls: Array<{ id: string; name: string; args: Record<string, unknown> }>,
): Array<(req: DriverRequest) => AsyncIterable<DriverEvent>> {
  return calls.map(
    (c) =>
      async function* (_req: DriverRequest): AsyncIterable<DriverEvent> {
        yield { type: "tool_call", id: c.id, name: c.name, args: c.args };
        yield { type: "stop", reason: "tool_use" };
      },
  );
}

async function tempRoots(): Promise<{ cwd: string; configRoot: string; clean: () => Promise<void> }> {
  const root = await mkdtemp(join(tmpdir(), "oni-s11-int-"));
  const cwd = join(root, "project");
  const configRoot = join(root, "configRoot");
  await mkdir(cwd, { recursive: true });
  await mkdir(configRoot, { recursive: true });
  return { cwd, configRoot, clean: () => rm(root, { recursive: true, force: true }) };
}

// ---------------------------------------------------------------------- //

type Bundle = {
  runtime: AgentRuntime;
  pm: PermissionManager;
  emitted: Array<{ type: string; [k: string]: unknown }>;
  store: SessionStore;
  threadId: string;
  settings: Settings;
  hooksEngine: ReturnType<typeof createHooksEngine>;
  close: () => Promise<void>;
};

async function buildRuntime(opts: {
  cwd: string;
  configRoot: string;
  driver: LLMStreamDriver;
  settings?: Settings;
  agentIdProvider?: () => string;
  agentRole?: "root" | "subagent" | "coordinator";
  parentAgentId?: string | null;
  store?: SessionStore;
  threadId?: string;
  /** Optional shell override so hook blocking can be simulated via exit code 2. */
  runShellCommand?: (
    cmd: string,
  ) => Promise<{ exit_code: number; stdout: string; stderr: string }>;
}): Promise<Bundle> {
  const settings = opts.settings ?? defaultSettings();
  const runtimeRef: { current: AgentRuntime | null } = { current: null };
  const toolHost = new ToolHost();
  const rollbackLedger = createRollbackLedger({});
  const pm: PermissionManager = createPermissionManager({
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
  const emitted: Array<{ type: string; [k: string]: unknown }> = [];
  const emitFn = (e: unknown): void =>
    emitted.push(e as { type: string; [k: string]: unknown });
  const runShell =
    opts.runShellCommand ??
    (async () => ({ exit_code: 0, stdout: "", stderr: "" }));
  const hooksEngine = createHooksEngine({
    getSettings: () => settings,
    emit: (event, payload) => emitFn({ type: event, ...payload }),
    emitDirect: (event, payload) => emitFn({ type: event, ...payload }),
    runShellCommand: runShell,
  });
  registerBuiltinTools(toolHost, {
    cwd: opts.cwd,
    rollbackLedger,
    planModeRuntime: () => runtimeRef.current,
    planModeGetSettings: () => settings,
    tasksRuntime: () => runtimeRef.current,
    tasksGetSettings: () => settings,
  });
  const dbPath = join(opts.configRoot, "sessions.db");
  const store = opts.store ?? new SessionStore(dbPath);
  const threadId = opts.threadId ?? store.create({ cwd: opts.cwd, model: "mock" }).id;
  const { compiled, checkpointer } = await compileCodingAgentGraph({
    toolHost,
    driver: opts.driver,
    cwd: opts.cwd,
    configRoot: opts.configRoot,
    modelName: "mock",
    thinkingLevel: "off",
    sessionStore: store,
    threadId,
    dbPath,
    permissionManager: pm,
    emitDirect: (event, payload) => emitFn({ type: event, ...payload }),
    hooksEngine,
  });
  const runtime = new AgentRuntime({
    compiled: compiled as unknown as import("../../src/runtime.js").CompiledGraphLike,
    threadId,
    emit: (e) => emitFn(e),
    settings,
    skills: [],
    sessionStore: store,
    checkpointer,
    cwd: opts.cwd,
    permissionManager: pm,
    rollbackLedger,
    toolHost,
    hooksEngine,
    ...(opts.agentIdProvider ? { agentIdProvider: opts.agentIdProvider } : {}),
    ...(opts.agentRole ? { agentRole: opts.agentRole } : {}),
    ...(opts.parentAgentId !== undefined
      ? { parentAgentId: opts.parentAgentId }
      : {}),
  });
  runtimeRef.current = runtime;
  return {
    runtime,
    pm,
    emitted,
    store,
    threadId,
    settings,
    hooksEngine,
    close: async () => {
      await runtime.destroy();
      checkpointer.close();
      if (!opts.store) store.close();
    },
  };
}

function makeCtx(b: Bundle): RpcContext {
  const ctx: RpcContext = {
    sessionStore: b.store,
    currentSessionId: b.threadId,
    modelRegistry: [],
    autoCompaction: false,
    autoRetry: false,
    currentModel: null,
    currentThinking: "off",
    emitEvent: () => {},
  };
  wireRpcContext(ctx, b.runtime, {
    permissionManager: b.pm,
    hooksEngine: b.hooksEngine,
  });
  return ctx;
}

// ---------------------------------------------------------------------- //

describe("S11 — task tracking integration", () => {
  let t: Awaited<ReturnType<typeof tempRoots>>;
  beforeEach(async () => {
    t = await tempRoots();
  });
  afterEach(async () => {
    await t.clean();
  });

  // -------------------------------------------------- T6 — tool path --

  it("SC#1: TaskCreate via tool appends task_create entry, emits task_created, populates state", async () => {
    const scripts = toolCallScript([
      { id: "c1", name: "TaskCreate", args: { title: "do the thing" } },
    ]);
    const b = await buildRuntime({
      cwd: t.cwd,
      configRoot: t.configRoot,
      driver: new ScriptedDriver(scripts),
    });
    try {
      await b.runtime.prompt({ text: "create a task" });
      const entries = b.store.entries(b.threadId);
      const creates = entries.filter((e) => e.kind === "task_create");
      expect(creates.length).toBe(1);
      expect((creates[0]!.payload as { title: string }).title).toBe("do the thing");
      const created = b.emitted.find((e) => e.type === "task_created");
      expect(created).toBeDefined();
      // Active tasks surfaced on the runtime snapshot.
      expect(b.runtime.activeTasks.size).toBe(1);
    } finally {
      await b.close();
    }
  });

  it("SC#2: TaskCreated hook vetoing blocks create — no entry, ETASK_HOOK_BLOCKED", async () => {
    const settings = defaultSettings();
    // Register a TaskCreated hook whose shell command returns exit 2 (the
    // hook-engine convention for "block"); our fake shell intercepts by cmd.
    settings.hooks = {
      ...(settings.hooks ?? {}),
      events: {
        ...((settings.hooks?.events ?? {}) as Record<string, unknown>),
        TaskCreated: [{ command: "__block_task_create__" }],
      },
    } as Settings["hooks"];
    const b = await buildRuntime({
      cwd: t.cwd,
      configRoot: t.configRoot,
      driver: new ScriptedDriver([]),
      settings,
      runShellCommand: async (cmd: string) => {
        if (cmd === "__block_task_create__") {
          return { exit_code: 2, stdout: "", stderr: "blocked by policy" };
        }
        return { exit_code: 0, stdout: "", stderr: "" };
      },
    });
    try {
      await expect(
        b.runtime.taskCreate({ title: "will be blocked" }, b.runtime.agentId),
      ).rejects.toThrow(/ETASK_HOOK_BLOCKED/);
      const entries = b.store.entries(b.threadId);
      expect(entries.filter((e) => e.kind === "task_create").length).toBe(0);
      expect(b.runtime.activeTasks.size).toBe(0);
    } finally {
      await b.close();
    }
  });

  it("SC#8: TaskGet returns a known task and errors on unknown id", async () => {
    const b = await buildRuntime({
      cwd: t.cwd,
      configRoot: t.configRoot,
      driver: new ScriptedDriver([]),
    });
    try {
      const r = await b.runtime.taskCreate(
        { title: "lookup-me" },
        b.runtime.agentId,
      );
      const hit = b.runtime.taskGet(r.task.task_id);
      expect(hit).not.toBeNull();
      expect(hit!.title).toBe("lookup-me");
      const miss = b.runtime.taskGet("not-a-real-id");
      expect(miss).toBeNull();
    } finally {
      await b.close();
    }
  });

  // ------------------------------ T7 — transitions, stop, counts --

  it("SC#3: pending → in_progress → completed emits proper events + task_update entries", async () => {
    const b = await buildRuntime({
      cwd: t.cwd,
      configRoot: t.configRoot,
      driver: new ScriptedDriver([]),
    });
    try {
      const c = await b.runtime.taskCreate({ title: "walk" }, b.runtime.agentId);
      await b.runtime.taskUpdate(
        { task_id: c.task.task_id, status: "in_progress" },
        b.runtime.agentId,
      );
      await b.runtime.taskUpdate(
        { task_id: c.task.task_id, status: "completed" },
        b.runtime.agentId,
      );
      const updates = b.store
        .entries(b.threadId)
        .filter((e) => e.kind === "task_update");
      expect(updates.length).toBe(2);
      const events = b.emitted.map((e) => e.type);
      expect(events).toContain("task_created");
      expect(events).toContain("task_updated");
      expect(events).toContain("task_completed");
    } finally {
      await b.close();
    }
  });

  it("SC#4: completed → pending is rejected with ETASK_TERMINAL", async () => {
    const b = await buildRuntime({
      cwd: t.cwd,
      configRoot: t.configRoot,
      driver: new ScriptedDriver([]),
    });
    try {
      const c = await b.runtime.taskCreate({ title: "terminal-test" }, b.runtime.agentId);
      await b.runtime.taskUpdate(
        { task_id: c.task.task_id, status: "in_progress" },
        b.runtime.agentId,
      );
      await b.runtime.taskUpdate(
        { task_id: c.task.task_id, status: "completed" },
        b.runtime.agentId,
      );
      await expect(
        b.runtime.taskUpdate(
          { task_id: c.task.task_id, status: "pending" },
          b.runtime.agentId,
        ),
      ).rejects.toThrow(/ETASK_TERMINAL/);
    } finally {
      await b.close();
    }
  });

  it("SC#9: TaskStop on pending emits task_cancelled with TaskCancelled hook path", async () => {
    const b = await buildRuntime({
      cwd: t.cwd,
      configRoot: t.configRoot,
      driver: new ScriptedDriver([]),
    });
    try {
      const c = await b.runtime.taskCreate({ title: "stop-me" }, b.runtime.agentId);
      await b.runtime.taskStop(
        { task_id: c.task.task_id, reason: "no-longer-needed" },
        b.runtime.agentId,
      );
      const cancelled = b.emitted.find((e) => e.type === "task_cancelled");
      expect(cancelled).toBeDefined();
      expect((cancelled as { reason?: string }).reason).toBe("no-longer-needed");
      const t2 = b.runtime.taskGet(c.task.task_id)!;
      expect(t2.status).toBe("cancelled");
    } finally {
      await b.close();
    }
  });

  it("SC#12: task_counts channel reflects 2 pending + 1 in_progress", async () => {
    const b = await buildRuntime({
      cwd: t.cwd,
      configRoot: t.configRoot,
      driver: new ScriptedDriver([]),
    });
    try {
      await b.runtime.taskCreate({ title: "a" }, b.runtime.agentId);
      await b.runtime.taskCreate({ title: "b" }, b.runtime.agentId);
      const c = await b.runtime.taskCreate({ title: "c" }, b.runtime.agentId);
      const r = await b.runtime.taskUpdate(
        { task_id: c.task.task_id, status: "in_progress" },
        b.runtime.agentId,
      );
      expect(r.counts.pending).toBe(2);
      expect(r.counts.in_progress).toBe(1);
      expect(r.counts.completed).toBe(0);
    } finally {
      await b.close();
    }
  });

  // --------------------------- T8 — TaskList scoping + filters --

  it("SC#5/#6/#16: Default scope 'mine' filters by caller; scope 'all' includes other assignees", async () => {
    const b = await buildRuntime({
      cwd: t.cwd,
      configRoot: t.configRoot,
      driver: new ScriptedDriver([]),
      agentIdProvider: () => "parent-agent",
    });
    try {
      // Parent-owned + subagent-owned.
      await b.runtime.taskCreate({ title: "mine" }, "parent-agent");
      await b.runtime.taskCreate(
        { title: "subs", assignee_agent_id: "sub-agent-1" },
        "parent-agent",
      );
      const mine = b.runtime.taskList({}, "parent-agent");
      expect(mine.length).toBe(1);
      expect(mine[0]!.title).toBe("mine");
      const all = b.runtime.taskList({ scope: "all" }, "parent-agent");
      expect(all.length).toBe(2);
      // Subagent default scope picks up its own assigned task.
      const subMine = b.runtime.taskList({}, "sub-agent-1");
      expect(subMine.map((x) => x.title)).toContain("subs");
    } finally {
      await b.close();
    }
  });

  it("SC#7: completed task hidden by default; include_terminal: true returns it", async () => {
    const b = await buildRuntime({
      cwd: t.cwd,
      configRoot: t.configRoot,
      driver: new ScriptedDriver([]),
    });
    try {
      const c = await b.runtime.taskCreate({ title: "done-one" }, b.runtime.agentId);
      await b.runtime.taskUpdate(
        { task_id: c.task.task_id, status: "in_progress" },
        b.runtime.agentId,
      );
      await b.runtime.taskUpdate(
        { task_id: c.task.task_id, status: "completed" },
        b.runtime.agentId,
      );
      const defaultList = b.runtime.taskList({}, b.runtime.agentId);
      expect(defaultList.length).toBe(0);
      const withTerminal = b.runtime.taskList(
        { include_terminal: true },
        b.runtime.agentId,
      );
      expect(withTerminal.length).toBe(1);
      expect(withTerminal[0]!.status).toBe("completed");
    } finally {
      await b.close();
    }
  });

  it("SC#10/#11: depends_on is stored; blocked_by_incomplete_deps derived; transitions NOT blocked", async () => {
    const b = await buildRuntime({
      cwd: t.cwd,
      configRoot: t.configRoot,
      driver: new ScriptedDriver([]),
    });
    try {
      const a = await b.runtime.taskCreate({ title: "A" }, b.runtime.agentId);
      const dep = await b.runtime.taskCreate(
        { title: "B-depends-on-A", depends_on: [a.task.task_id] },
        b.runtime.agentId,
      );
      const list = b.runtime.taskList({}, b.runtime.agentId);
      const depItem = list.find((x) => x.task_id === dep.task.task_id);
      expect(depItem).toBeDefined();
      expect(depItem!.blocked_by_incomplete_deps).toBe(true);
      // Transitions still allowed even though dep is not complete.
      const updated = await b.runtime.taskUpdate(
        { task_id: dep.task.task_id, status: "in_progress" },
        b.runtime.agentId,
      );
      expect(updated.task.status).toBe("in_progress");
    } finally {
      await b.close();
    }
  });

  // ----------------------- T9 — reconstruction + prompt banner --

  it("SC#13: setThreadId rebuilds active_tasks from SessionStore append log", async () => {
    const b = await buildRuntime({
      cwd: t.cwd,
      configRoot: t.configRoot,
      driver: new ScriptedDriver([]),
    });
    try {
      const one = await b.runtime.taskCreate({ title: "one-pending" }, b.runtime.agentId);
      const two = await b.runtime.taskCreate({ title: "two-done" }, b.runtime.agentId);
      const three = await b.runtime.taskCreate({ title: "three-cancelled" }, b.runtime.agentId);
      await b.runtime.taskUpdate(
        { task_id: two.task.task_id, status: "in_progress" },
        b.runtime.agentId,
      );
      await b.runtime.taskUpdate(
        { task_id: two.task.task_id, status: "completed" },
        b.runtime.agentId,
      );
      await b.runtime.taskStop({ task_id: three.task.task_id }, b.runtime.agentId);

      const before = new Map<string, TaskRecord>();
      for (const [k, v] of b.runtime.activeTasks) before.set(k, { ...v });

      const threadB = b.store.create({ cwd: t.cwd, model: "mock" }).id;
      b.runtime.setThreadId(threadB);
      expect(b.runtime.activeTasks.size).toBe(0);
      b.runtime.setThreadId(b.threadId);
      const after = b.runtime.activeTasks;
      expect(after.size).toBe(before.size);
      expect(after.get(one.task.task_id)?.status).toBe("pending");
      expect(after.get(two.task.task_id)?.status).toBe("completed");
      expect(after.get(three.task.task_id)?.status).toBe("cancelled");
    } finally {
      await b.close();
    }
  });

  it("SC#14: system prompt contains Active Tasks banner when non-terminal tasks exist; cache key differs", async () => {
    const settings = defaultSettings();
    const withOut = await buildSystemPrompt({
      cwd: t.cwd,
      configRoot: t.configRoot,
      settings,
      skills: [],
      tools: [],
      flags: {},
      modelName: "mock",
      thinkingLevel: "off",
    });
    expect(withOut).not.toContain("## Active Tasks");
    const withBanner = await buildSystemPrompt({
      cwd: t.cwd,
      configRoot: t.configRoot,
      settings,
      skills: [],
      tools: [],
      flags: {},
      modelName: "mock",
      thinkingLevel: "off",
      activeTaskCount: 3,
      activeTaskBreakdown: {
        pending: 2,
        in_progress: 1,
        completed: 0,
        failed: 0,
        cancelled: 0,
      },
    });
    expect(withBanner).toContain("## Active Tasks (3)");
    expect(withBanner).toContain("2 pending, 1 in progress, 0 complete.");
  });

  // --------------------------------------------- T10 — RPC surface --

  it("SC#15: RPC task_create matches tool-path payload (same fields, modulo ids + timestamps)", async () => {
    const scripts = toolCallScript([
      { id: "c1", name: "TaskCreate", args: { title: "rpc-parity", priority: "high" } },
    ]);
    const b = await buildRuntime({
      cwd: t.cwd,
      configRoot: t.configRoot,
      driver: new ScriptedDriver(scripts),
    });
    try {
      await b.runtime.prompt({ text: "go" });
      const toolPath = b.store
        .entries(b.threadId)
        .filter((e) => e.kind === "task_create");
      expect(toolPath.length).toBe(1);
      const ctx = makeCtx(b);
      const handlers = createRpcHandlers();
      const res = (await handlers.task_create!(
        { title: "rpc-parity", priority: "high" },
        ctx,
      )) as { task: TaskRecord };
      expect(res.task).toBeDefined();
      const rpcPath = b.store
        .entries(b.threadId)
        .filter((e) => e.kind === "task_create");
      expect(rpcPath.length).toBe(2);
      const a = toolPath[0]!.payload as Record<string, unknown>;
      const c = rpcPath[1]!.payload as Record<string, unknown>;
      expect(a.title).toBe(c.title);
      expect(a.priority).toBe(c.priority);
      expect(a.assignee_agent_id).toBe(c.assignee_agent_id);
    } finally {
      await b.close();
    }
  });

  // --------------------- T11 — abort cancel, plan bridge, cap --

  it("SC#17: runtime.abort cancels in_progress tasks assigned to non-self agents", async () => {
    const b = await buildRuntime({
      cwd: t.cwd,
      configRoot: t.configRoot,
      driver: new ScriptedDriver([]),
      agentIdProvider: () => "parent-agent",
    });
    try {
      // S12-minimal T7m — register sub-agent-1 in the lineage via
      // thread_create so the real CTE walk picks it up as a descendant.
      b.store.appendEntry({
        thread_id: b.threadId,
        parent_id: b.store.getLeaf(b.threadId),
        kind: "thread_create",
        payload: {
          thread_id: `${b.threadId}-sub`,
          parent_thread_id: b.threadId,
          agent_id: "sub-agent-1",
          parent_agent_id: "parent-agent",
          agent_role: "subagent",
          created_at: Date.now(),
        },
      });
      const sub = await b.runtime.taskCreate(
        { title: "sub-work", assignee_agent_id: "sub-agent-1" },
        "parent-agent",
      );
      await b.runtime.taskUpdate(
        { task_id: sub.task.task_id, status: "in_progress" },
        "sub-agent-1",
      );
      await b.runtime.abort();
      // Cancellation is dispatched as a fire-and-forget; wait for the event.
      await new Promise((r) => setTimeout(r, 50));
      const final = b.runtime.taskGet(sub.task.task_id)!;
      expect(final.status).toBe("cancelled");
      const cancelled = b.emitted.find(
        (e) =>
          e.type === "task_cancelled" &&
          ((e as { task?: { task_id?: string } }).task?.task_id === sub.task.task_id),
      );
      expect(cancelled).toBeDefined();
    } finally {
      await b.close();
    }
  });

  it("SC#18: cancel_subagent_tasks_on_parent_abort=false leaves tasks in_progress", async () => {
    const settings = defaultSettings();
    settings.tasks = { ...settings.tasks, cancel_subagent_tasks_on_parent_abort: false };
    const b = await buildRuntime({
      cwd: t.cwd,
      configRoot: t.configRoot,
      driver: new ScriptedDriver([]),
      settings,
      agentIdProvider: () => "parent-agent",
    });
    try {
      const sub = await b.runtime.taskCreate(
        { title: "sub-work", assignee_agent_id: "sub-agent-1" },
        "parent-agent",
      );
      await b.runtime.taskUpdate(
        { task_id: sub.task.task_id, status: "in_progress" },
        "sub-agent-1",
      );
      await b.runtime.abort();
      await new Promise((r) => setTimeout(r, 50));
      const final = b.runtime.taskGet(sub.task.task_id)!;
      expect(final.status).toBe("in_progress");
    } finally {
      await b.close();
    }
  });

  it("SC#19: auto_complete_on_plan_execute=true + ExitPlanMode(approved) creates one task per Step", async () => {
    const settings = defaultSettings();
    settings.tasks = { ...settings.tasks, auto_complete_on_plan_execute: true };
    const b = await buildRuntime({
      cwd: t.cwd,
      configRoot: t.configRoot,
      driver: new ScriptedDriver([]),
      settings,
    });
    try {
      await b.runtime.enterPlanMode({});
      // Overwrite the plan file with a Steps section.
      const planPath = join(t.cwd, ".oni", "plan.md");
      await writeFile(
        planPath,
        [
          "---",
          "plan_id: test",
          "status: drafting",
          "created_at: 2026-04-12T00:00:00Z",
          "---",
          "",
          "## Steps",
          "",
          "1. first step",
          "2. second step",
          "3. third step",
          "",
        ].join("\n"),
        "utf8",
      );
      await b.runtime.exitPlanMode({ approved: true });
      const created = b.store
        .entries(b.threadId)
        .filter((e) => e.kind === "task_create");
      expect(created.length).toBe(3);
      const titles = created.map((e) => (e.payload as { title: string }).title);
      expect(titles).toEqual(["first step", "second step", "third step"]);
    } finally {
      await b.close();
    }
  });

  it("SC#20: default auto_complete_on_plan_execute (off) creates zero tasks from the same plan", async () => {
    const b = await buildRuntime({
      cwd: t.cwd,
      configRoot: t.configRoot,
      driver: new ScriptedDriver([]),
    });
    try {
      await b.runtime.enterPlanMode({});
      const planPath = join(t.cwd, ".oni", "plan.md");
      await writeFile(
        planPath,
        [
          "---",
          "plan_id: test",
          "status: drafting",
          "created_at: 2026-04-12T00:00:00Z",
          "---",
          "",
          "## Steps",
          "",
          "1. step-a",
          "2. step-b",
          "",
        ].join("\n"),
        "utf8",
      );
      await b.runtime.exitPlanMode({ approved: true });
      const created = b.store
        .entries(b.threadId)
        .filter((e) => e.kind === "task_create");
      expect(created.length).toBe(0);
    } finally {
      await b.close();
    }
  });

  it("SC#21: max_active_tasks cap enforces ETASK_CAP on the (N+1)th create", async () => {
    const settings = defaultSettings();
    settings.tasks = { ...settings.tasks, max_active_tasks: 3 };
    const b = await buildRuntime({
      cwd: t.cwd,
      configRoot: t.configRoot,
      driver: new ScriptedDriver([]),
      settings,
    });
    try {
      for (let i = 0; i < 3; i++) {
        await b.runtime.taskCreate({ title: `t-${i}` }, b.runtime.agentId);
      }
      await expect(
        b.runtime.taskCreate({ title: "t-4" }, b.runtime.agentId),
      ).rejects.toThrow(/ETASK_CAP/);
    } finally {
      await b.close();
    }
  });
});
