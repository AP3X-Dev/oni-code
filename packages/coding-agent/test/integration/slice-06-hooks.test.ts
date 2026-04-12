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
import { createLoopDetector } from "../../src/loop-detector.js";
import { createRollbackLedger } from "../../src/rollback-ledger.js";
import { createBackgroundBashRegistry } from "../../src/tools/background-bash-registry.js";
import { createPermissionManager } from "../../src/permissions/manager.js";
import { createPermissionStorage } from "../../src/permissions/storage.js";
import { parseBashSafety } from "../../src/tools/bash-safety.js";
import { createHooksEngine } from "../../src/hooks/index.js";
import { createRpcHandlers, type RpcContext } from "../../src/modes/rpc.js";
import type {
  RunShellCommandOpts,
  RunShellCommandResult,
  HookSpec,
} from "../../src/hooks/index.js";
import type { Settings } from "../../src/types.js";

/**
 * S06 integration tests — hooks vertical.
 *
 * We inject a FAKE `runShellCommand` so tests don't depend on shell availability
 * / platform differences. The fake stores every invocation, and picks a response
 * based on the command string (the test authors canned responses keyed by cmd).
 * This is the standard "subprocess mock" pattern; it gives us deterministic
 * control over exit codes, stdout, and timeout paths.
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

function textOnlyScript(): readonly (readonly DriverEvent[])[] {
  return [[{ type: "text_delta", text: "done" }, { type: "stop", reason: "end_turn" }]];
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

type FakeShell = {
  run: (cmd: string, opts: RunShellCommandOpts) => Promise<RunShellCommandResult>;
  invocations: Array<{
    cmd: string;
    env: Record<string, string>;
    stdin: string;
    timeout_ms: number;
    cwd: string;
  }>;
};

/**
 * Fake shell. `responses` maps command string → response producer (or value).
 * Unmatched commands return `{exit_code: 0, stdout: "", stderr: ""}` (allow).
 */
function makeFakeShell(
  responses: Record<
    string,
    | RunShellCommandResult
    | ((opts: RunShellCommandOpts) => Promise<RunShellCommandResult> | RunShellCommandResult)
  > = {},
): FakeShell {
  const invocations: FakeShell["invocations"] = [];
  return {
    invocations,
    run: async (cmd, opts) => {
      invocations.push({
        cmd,
        env: opts.env,
        stdin: opts.stdin,
        timeout_ms: opts.timeout_ms,
        cwd: opts.cwd,
      });
      const resp = responses[cmd];
      if (resp === undefined) {
        return { exit_code: 0, stdout: "", stderr: "" };
      }
      if (typeof resp === "function") return resp(opts);
      return resp;
    },
  };
}

async function tempRoots(): Promise<{
  cwd: string;
  configRoot: string;
  clean: () => Promise<void>;
}> {
  const root = await mkdtemp(join(tmpdir(), "oni-s06-"));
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
  settings: Settings;
  shell: FakeShell;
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
  shellResponses?: Record<
    string,
    | RunShellCommandResult
    | ((opts: RunShellCommandOpts) => Promise<RunShellCommandResult> | RunShellCommandResult)
  >;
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

  // S05 — permission storage + manager (kept enabled so permission layer
  // is always present alongside hooks; PRP §NFR-6 — permissions BEFORE hooks).
  const permissionsPath = join(opts.cwd, ".oni", "permissions.json");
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

  // S06 — hooks engine with fake shell.
  const shell = makeFakeShell(opts.shellResponses);
  const hooksEngine = createHooksEngine({
    getSettings: () => settings,
    emit: (event, payload) => emitFn({ type: event, ...payload }),
    emitDirect: (event, payload) => emitFn({ type: event, ...payload }),
    runShellCommand: shell.run,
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
    hooksEngine,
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
    hooksEngine,
    ...(opts.agentIdProvider ? { agentIdProvider: opts.agentIdProvider } : {}),
    ...(opts.agentRole ? { agentRole: opts.agentRole } : {}),
    ...(opts.parentAgentId !== undefined ? { parentAgentId: opts.parentAgentId } : {}),
  });

  return {
    runtime,
    emitted,
    store,
    threadId,
    settings,
    shell,
    close: async () => {
      await runtime.destroy();
      checkpointer.close();
      store.close();
    },
  };
}

function hookSpec(cmd: string, extras: Partial<HookSpec> = {}): HookSpec {
  return { command: cmd, ...extras };
}

describe("S06 — hooks vertical", () => {
  let t: Awaited<ReturnType<typeof tempRoots>>;
  beforeEach(async () => {
    t = await tempRoots();
  });
  afterEach(async () => {
    await t.clean();
  });

  // ---------------------------------------------------- runtime lifecycle

  it("SessionStart fires once at construction; SessionEnd fires at destroy", async () => {
    const settings = defaultSettings();
    settings.permissions.mode = "auto";
    settings.hooks.events = {
      SessionStart: [hookSpec("SESSION_START")],
      SessionEnd: [hookSpec("SESSION_END")],
    };
    const driver = new ScriptedDriver(textOnlyScript());
    const b = await buildRuntime({
      cwd: t.cwd,
      configRoot: t.configRoot,
      driver,
      settings,
      shellResponses: {
        SESSION_START: { exit_code: 0, stdout: "", stderr: "" },
        SESSION_END: { exit_code: 0, stdout: "", stderr: "" },
      },
    });
    // SessionStart is fire-and-forget — wait a tick.
    await new Promise((r) => setTimeout(r, 20));
    expect(b.shell.invocations.find((i) => i.cmd === "SESSION_START")).toBeDefined();
    await b.close();
    expect(b.shell.invocations.find((i) => i.cmd === "SESSION_END")).toBeDefined();
  });

  it("UserPromptSubmit exit-2 rejects the prompt; no turn runs", async () => {
    const settings = defaultSettings();
    settings.permissions.mode = "auto";
    settings.hooks.events = {
      UserPromptSubmit: [hookSpec("BLOCK_PROMPT")],
    };
    const driver = new ScriptedDriver(textOnlyScript());
    const b = await buildRuntime({
      cwd: t.cwd,
      configRoot: t.configRoot,
      driver,
      settings,
      shellResponses: {
        BLOCK_PROMPT: { exit_code: 2, stdout: "", stderr: "nope" },
      },
    });
    try {
      await b.runtime.prompt({ text: "hi" });
      const rejected = b.emitted.find((e) => e.type === "prompt_rejected_by_hook");
      expect(rejected).toBeDefined();
      expect(String(rejected!.reason)).toContain("hook_exited_2");
      // No turn_start / turn_end fired.
      expect(b.emitted.find((e) => e.type === "turn_start")).toBeUndefined();
      expect(driver.calls.length).toBe(0);
    } finally {
      await b.close();
    }
  });

  it("TurnStart + TurnEnd fire around a normal turn (observational)", async () => {
    const settings = defaultSettings();
    settings.permissions.mode = "auto";
    settings.hooks.events = {
      TurnStart: [hookSpec("TURN_START")],
      TurnEnd: [hookSpec("TURN_END")],
    };
    const driver = new ScriptedDriver(textOnlyScript());
    const b = await buildRuntime({
      cwd: t.cwd,
      configRoot: t.configRoot,
      driver,
      settings,
    });
    try {
      await b.runtime.prompt({ text: "go" });
      expect(b.shell.invocations.find((i) => i.cmd === "TURN_START")).toBeDefined();
      expect(b.shell.invocations.find((i) => i.cmd === "TURN_END")).toBeDefined();
      // TurnEnd payload carries stop_reason.
      const turnEndInv = b.shell.invocations.find((i) => i.cmd === "TURN_END")!;
      const payload = JSON.parse(turnEndInv.stdin);
      expect(payload.event).toBe("TurnEnd");
      expect(typeof payload.stop_reason).toBe("string");
    } finally {
      await b.close();
    }
  });

  // ----------------------------------------------------- tool executor

  it("PreToolUse exit-2 blocks tool; no handler runs; tool result is EHOOK_BLOCK", async () => {
    const settings = defaultSettings();
    settings.permissions.mode = "auto";
    settings.hooks.events = {
      PreToolUse: [hookSpec("PRE_TOOL")],
    };
    const readmePath = join(t.cwd, "README.md");
    await writeFile(readmePath, "hello", "utf8");
    const driver = new ScriptedDriver(scriptSingleToolCall("read_file", { path: readmePath }));
    const b = await buildRuntime({
      cwd: t.cwd,
      configRoot: t.configRoot,
      driver,
      settings,
      shellResponses: {
        PRE_TOOL: { exit_code: 2, stdout: "", stderr: "nope" },
      },
    });
    try {
      await b.runtime.prompt({ text: "go" });
      const blocked = b.emitted.find((e) => e.type === "hook_blocked");
      expect(blocked).toBeDefined();
      expect(blocked!.event).toBe("PreToolUse");
      // llm_call emits tool_start to announce model intent; the executor
      // suppresses its OWN tool_start on a hook veto. Assert only tool_end
      // is absent (matches S05 semantics for policy_blocked).
      expect(b.emitted.find((e) => e.type === "tool_end")).toBeUndefined();
      // Second driver call sees the EHOOK_BLOCK tool result.
      const secondCall = driver.calls[1];
      expect(secondCall).toBeDefined();
      const toolMsgs = secondCall!.messages.filter((m) => m.role === "tool");
      expect(toolMsgs.length).toBeGreaterThan(0);
      const content = String(toolMsgs[0]!.content);
      expect(content).toContain("EHOOK_BLOCK");
    } finally {
      await b.close();
    }
  });

  it("PreToolUse JSON {block:true, reason} short-circuits with custom reason", async () => {
    const settings = defaultSettings();
    settings.permissions.mode = "auto";
    settings.hooks.events = {
      PreToolUse: [hookSpec("JSON_BLOCK")],
    };
    const readmePath = join(t.cwd, "README.md");
    await writeFile(readmePath, "hello", "utf8");
    const driver = new ScriptedDriver(scriptSingleToolCall("read_file", { path: readmePath }));
    const b = await buildRuntime({
      cwd: t.cwd,
      configRoot: t.configRoot,
      driver,
      settings,
      shellResponses: {
        JSON_BLOCK: {
          exit_code: 0,
          stdout: JSON.stringify({ block: true, reason: "custom-msg" }),
          stderr: "",
        },
      },
    });
    try {
      await b.runtime.prompt({ text: "go" });
      const blocked = b.emitted.find((e) => e.type === "hook_blocked");
      expect(blocked).toBeDefined();
      expect(blocked!.reason).toBe("custom-msg");
    } finally {
      await b.close();
    }
  });

  it("PostToolUse fires after successful tool; PostToolUseFailure after a failure", async () => {
    const settings = defaultSettings();
    settings.permissions.mode = "auto";
    settings.hooks.events = {
      PostToolUse: [hookSpec("POST_OK")],
      PostToolUseFailure: [hookSpec("POST_FAIL")],
    };
    const readmePath = join(t.cwd, "README.md");
    await writeFile(readmePath, "hello", "utf8");
    const driver = new ScriptedDriver(scriptSingleToolCall("read_file", { path: readmePath }));
    const b = await buildRuntime({
      cwd: t.cwd,
      configRoot: t.configRoot,
      driver,
      settings,
    });
    try {
      await b.runtime.prompt({ text: "go" });
      expect(b.shell.invocations.find((i) => i.cmd === "POST_OK")).toBeDefined();
      expect(b.shell.invocations.find((i) => i.cmd === "POST_FAIL")).toBeUndefined();
    } finally {
      await b.close();
    }

    // Now trigger a failure — read_file against a missing path.
    const driver2 = new ScriptedDriver(
      scriptSingleToolCall("read_file", { path: join(t.cwd, "does-not-exist.txt") }),
    );
    const b2 = await buildRuntime({
      cwd: t.cwd,
      configRoot: t.configRoot,
      driver: driver2,
      settings,
    });
    try {
      await b2.runtime.prompt({ text: "go" });
      expect(b2.shell.invocations.find((i) => i.cmd === "POST_FAIL")).toBeDefined();
    } finally {
      await b2.close();
    }
  });

  // --------------------------------------------------------- matcher

  it("matcher.tool='bash' → PreToolUse fires only for bash, not read_file", async () => {
    const settings = defaultSettings();
    settings.permissions.mode = "auto";
    settings.hooks.events = {
      PreToolUse: [hookSpec("BASH_ONLY", { matcher: { tool: "bash" } })],
    };
    const readmePath = join(t.cwd, "README.md");
    await writeFile(readmePath, "hello", "utf8");
    const driver = new ScriptedDriver(scriptSingleToolCall("read_file", { path: readmePath }));
    const b = await buildRuntime({
      cwd: t.cwd,
      configRoot: t.configRoot,
      driver,
      settings,
    });
    try {
      await b.runtime.prompt({ text: "go" });
      // read_file call — BASH_ONLY should NOT have been invoked.
      expect(b.shell.invocations.find((i) => i.cmd === "BASH_ONLY")).toBeUndefined();
    } finally {
      await b.close();
    }
  });

  it("onlyOnRoles=['subagent'] → hook does NOT fire for root context", async () => {
    const settings = defaultSettings();
    settings.permissions.mode = "auto";
    settings.hooks.events = {
      PreToolUse: [hookSpec("SUB_ONLY", { onlyOnRoles: ["subagent"] })],
    };
    const readmePath = join(t.cwd, "README.md");
    await writeFile(readmePath, "hello", "utf8");
    const driver = new ScriptedDriver(scriptSingleToolCall("read_file", { path: readmePath }));
    const b = await buildRuntime({
      cwd: t.cwd,
      configRoot: t.configRoot,
      driver,
      settings,
      agentRole: "root",
    });
    try {
      await b.runtime.prompt({ text: "go" });
      expect(b.shell.invocations.find((i) => i.cmd === "SUB_ONLY")).toBeUndefined();
    } finally {
      await b.close();
    }
  });

  // ----------------------------------------------------- fail_mode

  it("fail_mode='log' + errored hook: tool proceeds; hook_error surfaces", async () => {
    const settings = defaultSettings();
    settings.permissions.mode = "auto";
    settings.hooks.fail_mode = "log";
    settings.hooks.events = {
      PreToolUse: [hookSpec("ERR_PRE")],
    };
    const readmePath = join(t.cwd, "README.md");
    await writeFile(readmePath, "hello", "utf8");
    const driver = new ScriptedDriver(scriptSingleToolCall("read_file", { path: readmePath }));
    const b = await buildRuntime({
      cwd: t.cwd,
      configRoot: t.configRoot,
      driver,
      settings,
      shellResponses: {
        ERR_PRE: { exit_code: 1, stdout: "", stderr: "boom" },
      },
    });
    try {
      await b.runtime.prompt({ text: "go" });
      const hookErr = b.emitted.find((e) => e.type === "hook_error");
      expect(hookErr).toBeDefined();
      // Tool still ran.
      expect(b.emitted.find((e) => e.type === "tool_end")).toBeDefined();
    } finally {
      await b.close();
    }
  });

  it("fail_mode='block' + errored hook: tool blocked (EHOOK_BLOCK)", async () => {
    const settings = defaultSettings();
    settings.permissions.mode = "auto";
    settings.hooks.fail_mode = "block";
    settings.hooks.events = {
      PreToolUse: [hookSpec("ERR_BLOCK")],
    };
    const readmePath = join(t.cwd, "README.md");
    await writeFile(readmePath, "hello", "utf8");
    const driver = new ScriptedDriver(scriptSingleToolCall("read_file", { path: readmePath }));
    const b = await buildRuntime({
      cwd: t.cwd,
      configRoot: t.configRoot,
      driver,
      settings,
      shellResponses: {
        ERR_BLOCK: { exit_code: 1, stdout: "", stderr: "boom" },
      },
    });
    try {
      await b.runtime.prompt({ text: "go" });
      // Tool did NOT run (executor short-circuits; llm_call's tool_start
      // may still fire — see S05 semantics).
      expect(b.emitted.find((e) => e.type === "tool_end")).toBeUndefined();
      const secondCall = driver.calls[1];
      expect(secondCall).toBeDefined();
      const toolMsgs = secondCall!.messages.filter((m) => m.role === "tool");
      expect(String(toolMsgs[0]!.content)).toContain("EHOOK_BLOCK");
    } finally {
      await b.close();
    }
  });

  it("timeout: hook responds timed_out=true → treated per fail_mode (log → proceeds)", async () => {
    const settings = defaultSettings();
    settings.permissions.mode = "auto";
    settings.hooks.fail_mode = "log";
    settings.hooks.events = {
      PreToolUse: [hookSpec("SLOW", { timeout_ms: 50 })],
    };
    const readmePath = join(t.cwd, "README.md");
    await writeFile(readmePath, "hello", "utf8");
    const driver = new ScriptedDriver(scriptSingleToolCall("read_file", { path: readmePath }));
    const b = await buildRuntime({
      cwd: t.cwd,
      configRoot: t.configRoot,
      driver,
      settings,
      shellResponses: {
        // Simulate a kill-on-timeout result.
        SLOW: { exit_code: null, stdout: "", stderr: "", timed_out: true },
      },
    });
    try {
      await b.runtime.prompt({ text: "go" });
      const err = b.emitted.find((e) => e.type === "hook_error");
      expect(err).toBeDefined();
      expect(err!.timed_out).toBe(true);
      // Tool ran (log mode).
      expect(b.emitted.find((e) => e.type === "tool_end")).toBeDefined();
    } finally {
      await b.close();
    }
  });

  // --------------------------------------------------- multi + emit

  it("multiple hooks: first blocker stops remaining", async () => {
    const settings = defaultSettings();
    settings.permissions.mode = "auto";
    settings.hooks.events = {
      PreToolUse: [
        hookSpec("FIRST"),
        hookSpec("BLOCKER"),
        hookSpec("NEVER"),
      ],
    };
    const readmePath = join(t.cwd, "README.md");
    await writeFile(readmePath, "hello", "utf8");
    const driver = new ScriptedDriver(scriptSingleToolCall("read_file", { path: readmePath }));
    const b = await buildRuntime({
      cwd: t.cwd,
      configRoot: t.configRoot,
      driver,
      settings,
      shellResponses: {
        FIRST: { exit_code: 0, stdout: "", stderr: "" },
        BLOCKER: { exit_code: 2, stdout: "", stderr: "" },
        NEVER: { exit_code: 0, stdout: "", stderr: "" },
      },
    });
    try {
      await b.runtime.prompt({ text: "go" });
      const seen = b.shell.invocations.map((i) => i.cmd);
      expect(seen.includes("FIRST")).toBe(true);
      expect(seen.includes("BLOCKER")).toBe(true);
      expect(seen.includes("NEVER")).toBe(false);
    } finally {
      await b.close();
    }
  });

  it("hook stdout {emit: [...]} triggers named events via emitDirect", async () => {
    const settings = defaultSettings();
    settings.permissions.mode = "auto";
    settings.hooks.events = {
      PreToolUse: [hookSpec("EMITTER")],
    };
    const readmePath = join(t.cwd, "README.md");
    await writeFile(readmePath, "hello", "utf8");
    const driver = new ScriptedDriver(scriptSingleToolCall("read_file", { path: readmePath }));
    const b = await buildRuntime({
      cwd: t.cwd,
      configRoot: t.configRoot,
      driver,
      settings,
      shellResponses: {
        EMITTER: {
          exit_code: 0,
          stdout: JSON.stringify({
            emit: [{ name: "custom_event", payload: { ok: true } }],
          }),
          stderr: "",
        },
      },
    });
    try {
      await b.runtime.prompt({ text: "go" });
      const custom = b.emitted.find((e) => e.type === "custom_event");
      expect(custom).toBeDefined();
      expect(custom!.ok).toBe(true);
    } finally {
      await b.close();
    }
  });

  // ------------------------------------------------------ compaction

  it("PreCompact blocker skips compaction; compaction_skipped_by_hook fires", async () => {
    // We drive the compaction node directly via its unit-style invocation —
    // simpler than forcing a threshold overflow from the driver level.
    const settings = defaultSettings();
    settings.hooks.events = {
      PreCompact: [hookSpec("STOP_COMPACT")],
    };
    const shell = makeFakeShell({
      STOP_COMPACT: { exit_code: 2, stdout: "", stderr: "" },
    });
    const events: Array<{ type: string; [k: string]: unknown }> = [];
    const engine = createHooksEngine({
      getSettings: () => settings,
      emit: (ev, p) => events.push({ type: ev, ...p }),
      emitDirect: (ev, p) => events.push({ type: ev, ...p }),
      runShellCommand: shell.run,
    });
    const { makeCompactionNode } = await import("../../src/nodes/compaction.js");
    const node = makeCompactionNode({
      hooksEngine: engine,
      emitDirect: (ev, p) => events.push({ type: ev, ...p }),
    });
    const state = {
      messages: [],
      pending_tools: [],
      settings,
      skills: [],
      compact_needed: true,
      compact_reason: "manual" as const,
      aborted: false,
      halt_reason: null,
      halt_detail: null,
      overflow_attempted: false,
      agent_id: "agent-1",
      agent_role: "root" as const,
      parent_agent_id: null,
      turn_count: 0,
      model: "",
      thinking_level: "" as const,
      file_freshness: {},
    };
    const out = await node(state as unknown as import("../../src/state.js").CodingAgentState);
    expect(out.compact_needed).toBe(false);
    expect(events.find((e) => e.type === "compaction_skipped_by_hook")).toBeDefined();
    expect(shell.invocations.find((i) => i.cmd === "STOP_COMPACT")).toBeDefined();
  });

  // ------------------------------------------------------- RPC list_hooks

  it("list_hooks RPC returns enumerated specs from settings", async () => {
    const settings = defaultSettings();
    settings.permissions.mode = "auto";
    settings.hooks.events = {
      PreToolUse: [hookSpec("A"), hookSpec("B", { name: "beta" })],
      SessionStart: [hookSpec("S")],
    };
    const driver = new ScriptedDriver(textOnlyScript());
    const b = await buildRuntime({
      cwd: t.cwd,
      configRoot: t.configRoot,
      driver,
      settings,
    });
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
      const { createHooksEngine: _ } = await import("../../src/hooks/index.js");
      void _;
      // Reuse b.runtime but plug hooks engine into ctx via wireRpcContext.
      const engine = createHooksEngine({
        getSettings: () => settings,
        emit: () => {},
        emitDirect: () => {},
        runShellCommand: async () => ({ exit_code: 0, stdout: "", stderr: "" }),
      });
      wireRpcContext(ctx, b.runtime, { hooksEngine: engine });
      const handlers = createRpcHandlers();
      const res = (await handlers.list_hooks!({}, ctx)) as {
        hooks: Array<{ event: string; name: string }>;
      };
      expect(res.hooks.length).toBe(3);
      const byEvent = res.hooks.map((h) => h.event).sort();
      expect(byEvent).toEqual(["PreToolUse", "PreToolUse", "SessionStart"]);
      // name override respected.
      expect(res.hooks.find((h) => h.name === "beta")).toBeDefined();
      // filter by event
      const onlyPre = (await handlers.list_hooks!(
        { event: "PreToolUse" },
        ctx,
      )) as { hooks: unknown[] };
      expect(onlyPre.hooks).toHaveLength(2);
    } finally {
      await b.close();
    }
  });

  // --------------------------------------------------------- N=2 isolation

  it("N=2 isolation: two runtimes with their own hook engines don't cross-contaminate", async () => {
    const settings1 = defaultSettings();
    settings1.permissions.mode = "auto";
    settings1.hooks.events = {
      PreToolUse: [hookSpec("PARENT_BLOCK")],
    };
    const settings2 = defaultSettings();
    settings2.permissions.mode = "auto";
    settings2.hooks.events = {
      PreToolUse: [hookSpec("SUB_OK")],
    };
    const readmePath = join(t.cwd, "README.md");
    await writeFile(readmePath, "hello", "utf8");
    const driver1 = new ScriptedDriver(
      scriptSingleToolCall("read_file", { path: readmePath }),
    );
    const driver2 = new ScriptedDriver(
      scriptSingleToolCall("read_file", { path: readmePath }),
    );
    const b1 = await buildRuntime({
      cwd: t.cwd,
      configRoot: t.configRoot,
      driver: driver1,
      settings: settings1,
      agentIdProvider: () => "parent-agent",
      shellResponses: { PARENT_BLOCK: { exit_code: 2, stdout: "", stderr: "" } },
    });
    const b2 = await buildRuntime({
      cwd: t.cwd,
      configRoot: t.configRoot,
      driver: driver2,
      settings: settings2,
      agentIdProvider: () => "sub-agent",
      agentRole: "subagent",
      parentAgentId: "parent-agent",
    });
    try {
      // Parent blocks; subagent proceeds.
      await b1.runtime.prompt({ text: "p" });
      await b2.runtime.prompt({ text: "s" });
      const b1Blocked = b1.emitted.find((e) => e.type === "hook_blocked");
      expect(b1Blocked).toBeDefined();
      expect(b1Blocked!.agent_id).toBe("parent-agent");
      // b2's shell saw SUB_OK; b1's shell did NOT see SUB_OK.
      expect(b1.shell.invocations.find((i) => i.cmd === "SUB_OK")).toBeUndefined();
      expect(b2.shell.invocations.find((i) => i.cmd === "SUB_OK")).toBeDefined();
      // And no PARENT_BLOCK leaked into b2's shell invocations.
      expect(b2.shell.invocations.find((i) => i.cmd === "PARENT_BLOCK")).toBeUndefined();
    } finally {
      await b1.close();
      await b2.close();
    }
  });

  it("ONI_* env vars + JSON stdin payload reach the hook subprocess", async () => {
    const settings = defaultSettings();
    settings.permissions.mode = "auto";
    settings.hooks.events = {
      PreToolUse: [hookSpec("ENV_CHECK")],
    };
    const readmePath = join(t.cwd, "README.md");
    await writeFile(readmePath, "hello", "utf8");
    const driver = new ScriptedDriver(scriptSingleToolCall("read_file", { path: readmePath }));
    const b = await buildRuntime({
      cwd: t.cwd,
      configRoot: t.configRoot,
      driver,
      settings,
      agentIdProvider: () => "agent-xyz",
    });
    try {
      await b.runtime.prompt({ text: "go" });
      const inv = b.shell.invocations.find((i) => i.cmd === "ENV_CHECK");
      expect(inv).toBeDefined();
      expect(inv!.env.ONI_HOOK_EVENT).toBe("PreToolUse");
      expect(inv!.env.ONI_AGENT_ID).toBe("agent-xyz");
      expect(inv!.env.ONI_AGENT_ROLE).toBe("root");
      const parsedStdin = JSON.parse(inv!.stdin);
      expect(parsedStdin.event).toBe("PreToolUse");
      expect(parsedStdin.tool).toBe("read_file");
      expect(parsedStdin.agent_id).toBe("agent-xyz");
    } finally {
      await b.close();
    }
  });
});
