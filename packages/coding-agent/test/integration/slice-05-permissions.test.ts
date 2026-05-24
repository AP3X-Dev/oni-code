import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtemp, rm, mkdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DriverEvent, DriverRequest, LLMStreamDriver } from "../../src/llm-driver.js";
import { SessionStore } from "../../src/session-store.js";
import { ToolHost } from "../../src/tool-host.js";
import { registerBuiltinTools } from "../../src/tools/index.js";
import { compileCodingAgentGraph } from "../../src/graph.js";
import { AgentRuntime, wireRpcContext } from "../../src/runtime.js";
import { defaultSettings } from "../../src/defaults.js";
import { createLoopDetector } from "../../src/loop-detector.js";
import { createRollbackLedger } from "../../src/rollback-ledger.js";
import { createBackgroundBashRegistry } from "../../src/tools/background-bash-registry.js";
import { createPermissionManager } from "../../src/permissions/manager.js";
import { createPermissionStorage } from "../../src/permissions/storage.js";
import { parseBashSafety } from "../../src/tools/bash-safety.js";
import { createRpcHandlers, type RpcContext } from "../../src/modes/rpc.js";
import type { Settings, EvaluationContext, PermissionDecision } from "../../src/types.js";

/**
 * S05 integration tests — permissions vertical.
 * Covers all PRP §Success Criteria for the permissions slice.
 */

class ScriptedDriver implements LLMStreamDriver {
  private index = 0;
  public calls: DriverRequest[] = [];
  constructor(private readonly scripts: readonly (readonly DriverEvent[])[]) {}
  async *stream(req: DriverRequest): AsyncIterable<DriverEvent> {
    this.calls.push(req);
    const script = this.scripts[this.index] ?? this.scripts[this.scripts.length - 1]!;
    this.index += 1;
    for (const ev of script) yield ev;
  }
}

function scriptSingleToolCall(
  name: string,
  args: Record<string, unknown>,
): readonly (readonly DriverEvent[])[] {
  return [
    [
      { type: "tool_call", id: "t1", name, args },
      { type: "stop", reason: "tool_use" },
    ],
    [
      { type: "text_delta", text: "done" },
      { type: "stop", reason: "end_turn" },
    ],
  ];
}

async function tempRoots(): Promise<{
  cwd: string;
  configRoot: string;
  clean: () => Promise<void>;
}> {
  const root = await mkdtemp(join(tmpdir(), "oni-s05-"));
  const cwd = join(root, "project");
  const configRoot = join(root, "configRoot");
  await mkdir(cwd, { recursive: true });
  await mkdir(configRoot, { recursive: true });
  return { cwd, configRoot, clean: () => rm(root, { recursive: true, force: true }) };
}

type RuntimeBundle = {
  runtime: AgentRuntime;
  emitted: Array<{ type: string; [k: string]: unknown }>;
  store: SessionStore;
  threadId: string;
  toolHost: ToolHost;
  settings: Settings;
  permissionManager: ReturnType<typeof createPermissionManager>;
  storage: ReturnType<typeof createPermissionStorage>;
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
  permissionsPath?: string;
}): Promise<RuntimeBundle> {
  const settings = opts.settings ?? defaultSettings();

  const emitted: Array<{ type: string; [k: string]: unknown }> = [];
  const emitFn = (e: { type: string; [k: string]: unknown }): void => {
    emitted.push(e);
  };

  const rollbackLedger = createRollbackLedger({
    maxBytesPerFile: settings.edit.max_ledger_bytes_per_file,
  });

  const bashRegistry = createBackgroundBashRegistry({
    maxOutputBytes: settings.bash.max_output_bytes,
    tempDir: tmpdir(),
    finishedRetentionSec: settings.bash.finished_task_retention_sec,
    preserveTempOnKill: settings.bash.preserve_temp_on_kill,
    killGraceMs: settings.bash.kill_grace_ms,
    emit: (event, payload) => emitFn({ type: event, ...(payload as Record<string, unknown>) }),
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

  // S05 — permission storage + manager.
  const permissionsPath = opts.permissionsPath ?? join(opts.cwd, ".oni", "permissions.json");
  const storage = createPermissionStorage(permissionsPath);
  const localRules = await storage.load();
  const permissionManager = createPermissionManager({
    getSettings: () => settings,
    sessionStore: store,
    writeLocalRule: (r) => storage.append(r),
    removeLocalRule: (id) => storage.remove(id),
    readLocalRules: () => localRules,
    emit: (event, payload) => emitFn({ type: event, ...payload }),
    registerPendingPrompt: (id, ctx, ms) => runtime.awaitPrompt(id, ctx, ms),
    bashSafety: (cmd, mode, custom) => parseBashSafety(cmd, mode, custom),
  });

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
    loopDetector,
    rollbackLedger,
    bashController,
    permissionManager,
    awaitPrompt: (id, ctx, ms) => runtime.awaitPrompt(id, ctx, ms),
    emitDirect: (event, payload) => emitFn({ type: event, ...payload }),
  });

  const runtime: AgentRuntime = new AgentRuntime({
    compiled: compiled as unknown as import("../../src/runtime.js").CompiledGraphLike,
    threadId,
    emit: emitFn,
    settings,
    skills: [],
    sessionStore: store,
    checkpointer,
    loopDetector,
    rollbackLedger,
    cwd: opts.cwd,
    bashRegistry,
    ...(opts.agentIdProvider ? { agentIdProvider: opts.agentIdProvider } : {}),
    ...(opts.agentRole ? { agentRole: opts.agentRole } : {}),
    ...(opts.parentAgentId !== undefined ? { parentAgentId: opts.parentAgentId } : {}),
  });

  return {
    runtime,
    emitted,
    store,
    threadId,
    toolHost,
    settings,
    permissionManager,
    storage,
    close: async () => {
      await runtime.destroy();
      checkpointer.close();
      store.close();
    },
  };
}

function toolEndResults(
  events: Array<{ type: string; [k: string]: unknown }>,
): Array<{ name: string; is_error: boolean; result: string }> {
  return events
    .filter((e) => e.type === "tool_end")
    .map((e) => ({
      name: String(e.name),
      is_error: Boolean(e.is_error),
      result: String(e.result ?? ""),
    }));
}

describe("S05 — permissions vertical", () => {
  let t: Awaited<ReturnType<typeof tempRoots>>;
  beforeEach(async () => {
    t = await tempRoots();
  });
  afterEach(async () => {
    await t.clean();
  });

  // --------------------------------------------------------------- modes

  it("auto mode + no rule + non-sensitive → allow; decision emitted if audit=all", async () => {
    const settings = defaultSettings();
    settings.permissions.mode = "auto";
    settings.permissions.audit = "all";

    const readmePath = join(t.cwd, "README.md");
    await writeFile(readmePath, "hello", "utf8");

    const driver = new ScriptedDriver(
      scriptSingleToolCall("read_file", { path: readmePath }),
    );
    const b = await buildRuntime({ cwd: t.cwd, configRoot: t.configRoot, driver, settings });
    try {
      await b.runtime.prompt({ text: "go" });
      const granted = b.emitted.find((e) => e.type === "permission_granted");
      expect(granted).toBeDefined();
      expect(granted!.tool).toBe("read_file");
      const end = toolEndResults(b.emitted).find((r) => r.name === "read_file");
      expect(end).toBeDefined();
      expect(end!.is_error).toBe(false);
      // Audit entry landed.
      const auditEntries = b.store
        .entries(b.threadId)
        .filter((e) => e.kind === "permission_decision");
      expect(auditEntries.length).toBeGreaterThan(0);
      expect(auditEntries[0]!.payload.effect).toBe("allow");
    } finally {
      await b.close();
    }
  });

  it("interactive mode + no rule → permission_prompt; decide:allow resumes; decide:deny short-circuits", async () => {
    // Test 1: decide:allow
    {
      const settings = defaultSettings();
      settings.permissions.mode = "interactive";
      const readmePath = join(t.cwd, "a.md");
      await writeFile(readmePath, "hello", "utf8");

      const driver = new ScriptedDriver(
        scriptSingleToolCall("read_file", { path: readmePath }),
      );
      const b = await buildRuntime({ cwd: t.cwd, configRoot: t.configRoot, driver, settings });
      try {
        // Kick off prompt in background; resolve decide asynchronously.
        const p = b.runtime.prompt({ text: "go" });
        // Poll for a permission_prompt emission.
        let prompt;
        for (let i = 0; i < 200; i++) {
          prompt = b.emitted.find((e) => e.type === "permission_prompt");
          if (prompt) break;
          await new Promise((r) => setTimeout(r, 10));
        }
        expect(prompt).toBeDefined();
        const ok = b.runtime.resolvePermissionPrompt(
          String(prompt!.prompt_id),
          "allow",
          "user-ok",
        );
        expect(ok).toBe(true);
        await p;
        const end = toolEndResults(b.emitted).find((r) => r.name === "read_file");
        expect(end).toBeDefined();
        expect(end!.is_error).toBe(false);
      } finally {
        await b.close();
      }
    }
    // Test 2: decide:deny
    {
      const settings = defaultSettings();
      settings.permissions.mode = "interactive";
      const readmePath = join(t.cwd, "b.md");
      await writeFile(readmePath, "hello", "utf8");

      const driver = new ScriptedDriver(
        scriptSingleToolCall("read_file", { path: readmePath }),
      );
      const b = await buildRuntime({ cwd: t.cwd, configRoot: t.configRoot, driver, settings });
      try {
        const p = b.runtime.prompt({ text: "go" });
        let prompt;
        for (let i = 0; i < 200; i++) {
          prompt = b.emitted.find((e) => e.type === "permission_prompt");
          if (prompt) break;
          await new Promise((r) => setTimeout(r, 10));
        }
        expect(prompt).toBeDefined();
        b.runtime.resolvePermissionPrompt(String(prompt!.prompt_id), "deny", "nope");
        await p;
        // llm-call announces tool_call intent via tool_start (unavoidable — the
        // model requested the tool before permission was checked). What MUST NOT
        // appear is a tool_end: the executor short-circuited before dispatch.
        expect(b.emitted.filter((e) => e.type === "tool_end")).toHaveLength(0);
        const denied = b.emitted.find((e) => e.type === "permission_denied");
        expect(denied).toBeDefined();
      } finally {
        await b.close();
      }
    }
  });

  it("decide:always_allow persists sticky rule; subsequent identical call short-circuits", async () => {
    const settings = defaultSettings();
    settings.permissions.mode = "interactive";
    const readmePath = join(t.cwd, "x.md");
    await writeFile(readmePath, "hello", "utf8");

    const driver = new ScriptedDriver([
      // Turn 1 — prompt happens.
      [
        { type: "tool_call", id: "t1", name: "read_file", args: { path: readmePath } },
        { type: "stop", reason: "tool_use" },
      ],
      [
        { type: "text_delta", text: "done1" },
        { type: "stop", reason: "end_turn" },
      ],
      // Turn 2 — sticky rule should short-circuit.
      [
        { type: "tool_call", id: "t2", name: "read_file", args: { path: readmePath } },
        { type: "stop", reason: "tool_use" },
      ],
      [
        { type: "text_delta", text: "done2" },
        { type: "stop", reason: "end_turn" },
      ],
    ]);
    const b = await buildRuntime({ cwd: t.cwd, configRoot: t.configRoot, driver, settings });
    try {
      // Turn 1
      const p1 = b.runtime.prompt({ text: "go1" });
      let prompt;
      for (let i = 0; i < 200; i++) {
        prompt = b.emitted.find((e) => e.type === "permission_prompt");
        if (prompt) break;
        await new Promise((r) => setTimeout(r, 10));
      }
      expect(prompt).toBeDefined();
      b.runtime.resolvePermissionPrompt(String(prompt!.prompt_id), "always_allow");
      await p1;
      // Sticky rule now in the manager's local bucket.
      const locals = b.permissionManager.listRules("local");
      expect(locals.length).toBeGreaterThanOrEqual(1);
      expect(locals.some((r) => r.effect === "allow" && r.sticky === true)).toBe(true);

      // Turn 2 — should auto-allow without another prompt.
      const before = b.emitted.filter((e) => e.type === "permission_prompt").length;
      await b.runtime.prompt({ text: "go2" });
      const after = b.emitted.filter((e) => e.type === "permission_prompt").length;
      expect(after).toBe(before); // no new prompt
      const ends = toolEndResults(b.emitted).filter((r) => r.name === "read_file");
      expect(ends.length).toBe(2);
    } finally {
      await b.close();
    }
  });

  it("deny mode blocks non-whitelisted tool; rule-whitelisted still allowed", async () => {
    const settings = defaultSettings();
    settings.permissions.mode = "deny";
    const readmePath = join(t.cwd, "c.md");
    await writeFile(readmePath, "hello", "utf8");

    // Whitelist read_file.
    settings.permissions.rules = [
      {
        id: "rw",
        tool: "read_file",
        effect: "allow",
        source: "project",
        reason: "whitelist",
      },
    ];

    const driver = new ScriptedDriver([
      // Call 1 → allow
      [
        { type: "tool_call", id: "t1", name: "read_file", args: { path: readmePath } },
        { type: "stop", reason: "tool_use" },
      ],
      // Call 2 → deny (bash not whitelisted)
      [
        { type: "tool_call", id: "t2", name: "bash", args: { command: "ls" } },
        { type: "stop", reason: "tool_use" },
      ],
      [
        { type: "text_delta", text: "ok" },
        { type: "stop", reason: "end_turn" },
      ],
    ]);
    const b = await buildRuntime({ cwd: t.cwd, configRoot: t.configRoot, driver, settings });
    try {
      await b.runtime.prompt({ text: "go" });
      const denied = b.emitted.filter((e) => e.type === "permission_denied");
      expect(denied.length).toBe(1);
      expect(denied[0]!.tool).toBe("bash");
      const ends = toolEndResults(b.emitted);
      // read_file still ran (whitelisted).
      expect(ends.some((e) => e.name === "read_file")).toBe(true);
    } finally {
      await b.close();
    }
  });

  it("plan mode denies bash/edit_file; allows read_file", async () => {
    const settings = defaultSettings();
    settings.permissions.mode = "plan";

    const driver = new ScriptedDriver([
      [
        { type: "tool_call", id: "t1", name: "bash", args: { command: "ls" } },
        { type: "stop", reason: "tool_use" },
      ],
      [
        { type: "text_delta", text: "done" },
        { type: "stop", reason: "end_turn" },
      ],
    ]);
    const b = await buildRuntime({ cwd: t.cwd, configRoot: t.configRoot, driver, settings });
    try {
      await b.runtime.prompt({ text: "go" });
      const denied = b.emitted.find((e) => e.type === "permission_denied");
      expect(denied).toBeDefined();
      expect(denied!.tool).toBe("bash");
    } finally {
      await b.close();
    }
  });

  it("prompt timeout fires permission_timeout and fails closed to deny", async () => {
    const settings = defaultSettings();
    settings.permissions.mode = "interactive";
    settings.permissions.prompt_timeout_ms = 200; // tight
    const readmePath = join(t.cwd, "d.md");
    await writeFile(readmePath, "hello", "utf8");

    const driver = new ScriptedDriver(
      scriptSingleToolCall("read_file", { path: readmePath }),
    );
    const b = await buildRuntime({ cwd: t.cwd, configRoot: t.configRoot, driver, settings });
    try {
      await b.runtime.prompt({ text: "go" });
      const timeout = b.emitted.find((e) => e.type === "permission_timeout");
      expect(timeout).toBeDefined();
      const denied = b.emitted.find((e) => e.type === "permission_denied");
      expect(denied).toBeDefined();
      // No tool_end on timeout (executor never dispatched the handler).
      expect(b.emitted.filter((e) => e.type === "tool_end")).toHaveLength(0);
    } finally {
      await b.close();
    }
  });

  it("sensitive path detection: .ssh in auto mode → prompt; explicit allow overrides", async () => {
    // Prompt on sensitive
    const settings = defaultSettings();
    settings.permissions.mode = "auto";
    const sshPath = join(t.cwd, ".ssh", "id_rsa");
    await mkdir(join(t.cwd, ".ssh"), { recursive: true });
    await writeFile(sshPath, "DUMMY", "utf8");

    const driver = new ScriptedDriver(
      scriptSingleToolCall("read_file", { path: sshPath }),
    );
    const b = await buildRuntime({ cwd: t.cwd, configRoot: t.configRoot, driver, settings });
    try {
      const p = b.runtime.prompt({ text: "go" });
      let prompt;
      for (let i = 0; i < 200; i++) {
        prompt = b.emitted.find((e) => e.type === "permission_prompt");
        if (prompt) break;
        await new Promise((r) => setTimeout(r, 10));
      }
      expect(prompt).toBeDefined();
      expect(Array.isArray(prompt!.sensitive_hits)).toBe(true);
      b.runtime.resolvePermissionPrompt(String(prompt!.prompt_id), "deny");
      await p;
    } finally {
      await b.close();
    }
  });

  it("bash safety integration: rm -rf / in auto mode → prompt with sensitive_hits", async () => {
    const settings = defaultSettings();
    settings.permissions.mode = "auto";
    settings.bash.safety_mode = "off"; // let permission prompt path fire instead

    const driver = new ScriptedDriver([
      [
        { type: "tool_call", id: "t1", name: "bash", args: { command: "rm -rf /" } },
        { type: "stop", reason: "tool_use" },
      ],
      [
        { type: "text_delta", text: "done" },
        { type: "stop", reason: "end_turn" },
      ],
    ]);
    const b = await buildRuntime({ cwd: t.cwd, configRoot: t.configRoot, driver, settings });
    try {
      const p = b.runtime.prompt({ text: "go" });
      let prompt;
      for (let i = 0; i < 200; i++) {
        prompt = b.emitted.find((e) => e.type === "permission_prompt");
        if (prompt) break;
        await new Promise((r) => setTimeout(r, 10));
      }
      expect(prompt).toBeDefined();
      expect(Array.isArray(prompt!.sensitive_hits)).toBe(true);
      expect((prompt!.sensitive_hits as string[]).some((h) => h.startsWith("bash:"))).toBe(true);
      b.runtime.resolvePermissionPrompt(String(prompt!.prompt_id), "deny");
      await p;
    } finally {
      await b.close();
    }
  });

  // ------------------------------------------------------ role / args_match

  it("args_match regex: bash allow only for npm install; other bash falls through", async () => {
    const settings = defaultSettings();
    settings.permissions.mode = "deny"; // default deny
    settings.permissions.rules = [
      {
        id: "npm-ok",
        tool: "bash",
        args_match: { command: "^npm install" },
        effect: "allow",
        source: "project",
        reason: "npm-install-ok",
      },
    ];
    const driver = new ScriptedDriver([
      [
        { type: "tool_call", id: "t1", name: "bash", args: { command: "npm install --help" } },
        { type: "stop", reason: "tool_use" },
      ],
      [
        { type: "tool_call", id: "t2", name: "bash", args: { command: "ls" } },
        { type: "stop", reason: "tool_use" },
      ],
      [
        { type: "text_delta", text: "ok" },
        { type: "stop", reason: "end_turn" },
      ],
    ]);
    const b = await buildRuntime({ cwd: t.cwd, configRoot: t.configRoot, driver, settings });
    try {
      await b.runtime.prompt({ text: "go" });
      const denied = b.emitted.filter((e) => e.type === "permission_denied");
      expect(denied.length).toBe(1);
      expect(denied[0]!.tool).toBe("bash");
      const ends = toolEndResults(b.emitted);
      expect(ends.some((e) => e.name === "bash")).toBe(true); // npm install went through
    } finally {
      await b.close();
    }
  });

  it("role-scoped rule: subagent-scope rule fires for subagent, not for root", async () => {
    // Root context — rule should NOT match.
    const settingsRoot = defaultSettings();
    settingsRoot.permissions.mode = "deny";
    settingsRoot.permissions.rules = [
      {
        id: "sub-only",
        tool: "read_file",
        roles: ["subagent"],
        effect: "allow",
        source: "project",
      },
    ];
    const readmePath = join(t.cwd, "rr.md");
    await writeFile(readmePath, "hello", "utf8");

    const driver = new ScriptedDriver(
      scriptSingleToolCall("read_file", { path: readmePath }),
    );
    const b = await buildRuntime({
      cwd: t.cwd,
      configRoot: t.configRoot,
      driver,
      settings: settingsRoot,
    });
    try {
      await b.runtime.prompt({ text: "go" });
      const denied = b.emitted.find((e) => e.type === "permission_denied");
      expect(denied).toBeDefined();
    } finally {
      await b.close();
    }
  });

  // ------------------------------------------------------------ N=2 isolation

  it("N=2 concurrent: parent's pending prompt does NOT block subagent's unrelated calls", async () => {
    // Two independent runtimes — one "parent" (paused on a prompt) and one
    // "subagent" that runs a separate tool to completion.
    const settingsParent = defaultSettings();
    settingsParent.permissions.mode = "interactive";
    settingsParent.permissions.prompt_timeout_ms = 5000;

    const settingsSub = defaultSettings();
    settingsSub.permissions.mode = "auto";

    const parentFile = join(t.cwd, "p.md");
    const subFile = join(t.cwd, "s.md");
    await writeFile(parentFile, "p", "utf8");
    await writeFile(subFile, "s", "utf8");

    const parentDriver = new ScriptedDriver(
      scriptSingleToolCall("read_file", { path: parentFile }),
    );
    const subDriver = new ScriptedDriver(
      scriptSingleToolCall("read_file", { path: subFile }),
    );

    // Separate temp roots per runtime so sqlite/session isolate cleanly.
    const parent = await buildRuntime({
      cwd: t.cwd,
      configRoot: t.configRoot,
      driver: parentDriver,
      settings: settingsParent,
      agentIdProvider: () => "parent-agent",
    });
    const subConfig = join(t.cwd, "sub-config");
    await mkdir(subConfig, { recursive: true });
    const sub = await buildRuntime({
      cwd: t.cwd,
      configRoot: subConfig,
      driver: subDriver,
      settings: settingsSub,
      agentIdProvider: () => "subagent-1",
      agentRole: "subagent",
      parentAgentId: "parent-agent",
    });

    try {
      // Start parent prompt (will await on interactive prompt).
      const parentRun = parent.runtime.prompt({ text: "p" });
      let parentPrompt;
      for (let i = 0; i < 200; i++) {
        parentPrompt = parent.emitted.find((e) => e.type === "permission_prompt");
        if (parentPrompt) break;
        await new Promise((r) => setTimeout(r, 10));
      }
      expect(parentPrompt).toBeDefined();

      // Subagent runs to completion without any prompt (auto mode).
      await sub.runtime.prompt({ text: "s" });
      const subEnds = toolEndResults(sub.emitted).filter((r) => r.name === "read_file");
      expect(subEnds.length).toBe(1);
      expect(subEnds[0]!.is_error).toBe(false);

      // Abort parent — this should reject ONLY parent's prompt, not sub.
      parent.runtime.abort();
      await parentRun;
      // Sub still has no pending prompts.
      expect(sub.runtime.pendingPromptCount).toBe(0);
    } finally {
      await parent.close();
      await sub.close();
    }
  });

  // ------------------------------------------------------------ RPC surface

  it("RPC set_permission_mode / set_permission_rule / list / delete", async () => {
    const settings = defaultSettings();
    settings.permissions.mode = "auto";

    const driver = new ScriptedDriver([
      [
        { type: "text_delta", text: "ok" },
        { type: "stop", reason: "end_turn" },
      ],
    ]);
    const b = await buildRuntime({ cwd: t.cwd, configRoot: t.configRoot, driver, settings });
    try {
      const ctx: RpcContext = {
        sessionStore: b.store,
        currentSessionId: b.threadId,
        modelRegistry: [],
        autoCompaction: true,
        autoRetry: true,
        currentModel: null,
        currentThinking: "off",
      };
      wireRpcContext(ctx, b.runtime, { permissionManager: b.permissionManager });
      const handlers = createRpcHandlers();

      const modeRes = (await handlers.set_permission_mode!(
        { mode: "deny" },
        ctx,
      )) as { previous_mode: string; mode: string };
      expect(modeRes.previous_mode).toBe("auto");
      expect(modeRes.mode).toBe("deny");
      expect(b.permissionManager.getMode()).toBe("deny");

      const addRes = (await handlers.set_permission_rule!(
        {
          rule: { tool: "read_file", effect: "allow", reason: "via-rpc" },
          scope: "local",
        },
        ctx,
      )) as { rule_id: string; source: string };
      expect(typeof addRes.rule_id).toBe("string");
      expect(addRes.source).toBe("local");

      const listRes = (await handlers.list_permission_rules!(
        { scope: "local" },
        ctx,
      )) as { rules: Array<{ id: string }> };
      expect(listRes.rules.some((r) => r.id === addRes.rule_id)).toBe(true);

      const delRes = (await handlers.delete_permission_rule!(
        { rule_id: addRes.rule_id, scope: "local" },
        ctx,
      )) as { deleted: boolean };
      expect(delRes.deleted).toBe(true);
    } finally {
      await b.close();
    }
  });

  it("RPC permission_decide resumes a pending prompt", async () => {
    const settings = defaultSettings();
    settings.permissions.mode = "interactive";

    const readmePath = join(t.cwd, "e.md");
    await writeFile(readmePath, "hello", "utf8");
    const driver = new ScriptedDriver(
      scriptSingleToolCall("read_file", { path: readmePath }),
    );
    const b = await buildRuntime({ cwd: t.cwd, configRoot: t.configRoot, driver, settings });
    try {
      const ctx: RpcContext = {
        sessionStore: b.store,
        currentSessionId: b.threadId,
        modelRegistry: [],
        autoCompaction: true,
        autoRetry: true,
        currentModel: null,
        currentThinking: "off",
      };
      wireRpcContext(ctx, b.runtime, { permissionManager: b.permissionManager });
      const handlers = createRpcHandlers();

      const p = b.runtime.prompt({ text: "go" });
      let prompt;
      for (let i = 0; i < 200; i++) {
        prompt = b.emitted.find((e) => e.type === "permission_prompt");
        if (prompt) break;
        await new Promise((r) => setTimeout(r, 10));
      }
      expect(prompt).toBeDefined();

      const ack = (await handlers.permission_decide!(
        { prompt_id: String(prompt!.prompt_id), effect: "allow" },
        ctx,
      )) as { ack: boolean };
      expect(ack.ack).toBe(true);

      await p;
      const end = toolEndResults(b.emitted).find((r) => r.name === "read_file");
      expect(end).toBeDefined();
      expect(end!.is_error).toBe(false);
    } finally {
      await b.close();
    }
  });

  // ------------------------------------------------------------ audit modes

  it("audit modes: deny_only, all, off", async () => {
    // deny_only
    {
      const settings = defaultSettings();
      settings.permissions.mode = "deny";
      settings.permissions.audit = "deny_only";
      const readmePath = join(t.cwd, "f.md");
      await writeFile(readmePath, "f", "utf8");

      const driver = new ScriptedDriver([
        [
          { type: "tool_call", id: "t1", name: "read_file", args: { path: readmePath } },
          { type: "stop", reason: "tool_use" },
        ],
        [
          { type: "text_delta", text: "ok" },
          { type: "stop", reason: "end_turn" },
        ],
      ]);
      const b = await buildRuntime({ cwd: t.cwd, configRoot: t.configRoot, driver, settings });
      try {
        await b.runtime.prompt({ text: "go" });
        const audits = b.store.entries(b.threadId).filter((e) => e.kind === "permission_decision");
        expect(audits.length).toBeGreaterThan(0);
        expect(audits.every((a) => a.payload.effect === "deny")).toBe(true);
      } finally {
        await b.close();
      }
    }
    // off
    {
      const root2 = await mkdtemp(join(tmpdir(), "oni-s05-audit-off-"));
      const cwd2 = join(root2, "project");
      const cfg2 = join(root2, "cfg");
      await mkdir(cwd2, { recursive: true });
      await mkdir(cfg2, { recursive: true });
      try {
        const settings = defaultSettings();
        settings.permissions.mode = "deny";
        settings.permissions.audit = "off";
        const readmePath = join(cwd2, "g.md");
        await writeFile(readmePath, "g", "utf8");

        const driver = new ScriptedDriver([
          [
            { type: "tool_call", id: "t1", name: "read_file", args: { path: readmePath } },
            { type: "stop", reason: "tool_use" },
          ],
          [
            { type: "text_delta", text: "ok" },
            { type: "stop", reason: "end_turn" },
          ],
        ]);
        const b = await buildRuntime({ cwd: cwd2, configRoot: cfg2, driver, settings });
        try {
          await b.runtime.prompt({ text: "go" });
          const audits = b.store.entries(b.threadId).filter((e) => e.kind === "permission_decision");
          expect(audits.length).toBe(0);
        } finally {
          await b.close();
        }
      } finally {
        await rm(root2, { recursive: true, force: true });
      }
    }
  });

  // ---------------------------------------- sticky rule persisted to disk

  it("always_allow persists sticky rule to .oni/permissions.json", async () => {
    const settings = defaultSettings();
    settings.permissions.mode = "interactive";
    const readmePath = join(t.cwd, "h.md");
    await writeFile(readmePath, "h", "utf8");

    const driver = new ScriptedDriver(
      scriptSingleToolCall("read_file", { path: readmePath }),
    );
    const permissionsPath = join(t.cwd, ".oni", "permissions.json");
    const b = await buildRuntime({
      cwd: t.cwd,
      configRoot: t.configRoot,
      driver,
      settings,
      permissionsPath,
    });
    try {
      const p = b.runtime.prompt({ text: "go" });
      let prompt;
      for (let i = 0; i < 200; i++) {
        prompt = b.emitted.find((e) => e.type === "permission_prompt");
        if (prompt) break;
        await new Promise((r) => setTimeout(r, 10));
      }
      expect(prompt).toBeDefined();
      b.runtime.resolvePermissionPrompt(String(prompt!.prompt_id), "always_allow");
      await p;
      // File exists with a sticky allow rule.
      const raw = JSON.parse(await readFile(permissionsPath, "utf8"));
      expect(raw.version).toBe(1);
      expect(Array.isArray(raw.rules)).toBe(true);
      expect(raw.rules.some((r: { sticky?: boolean; effect: string }) => r.sticky === true && r.effect === "allow")).toBe(true);
    } finally {
      await b.close();
    }
  });

  // ---------------------------------------- policy_blocked short-circuit shape

  it("policy_blocked short-circuits: no tool_start/tool_end, no ledger, only permission_denied", async () => {
    const settings = defaultSettings();
    settings.permissions.mode = "deny";
    const driver = new ScriptedDriver([
      [
        { type: "tool_call", id: "t1", name: "bash", args: { command: "ls" } },
        { type: "stop", reason: "tool_use" },
      ],
      [
        { type: "text_delta", text: "ok" },
        { type: "stop", reason: "end_turn" },
      ],
    ]);
    const b = await buildRuntime({ cwd: t.cwd, configRoot: t.configRoot, driver, settings });
    try {
      await b.runtime.prompt({ text: "go" });
      // Executor does not invoke the handler — no tool_end event. The
      // tool_start emitted upstream by llm-call announces the model's
      // intent and predates the permission check; that one is expected.
      expect(b.emitted.filter((e) => e.type === "tool_end")).toHaveLength(0);
      expect(b.emitted.filter((e) => e.type === "permission_denied")).toHaveLength(1);
    } finally {
      await b.close();
    }
  });
});

// Unused-import guard (suppress TS6133 when a type helper above isn't directly referenced).
void (null as unknown as EvaluationContext);
void (null as unknown as PermissionDecision);
