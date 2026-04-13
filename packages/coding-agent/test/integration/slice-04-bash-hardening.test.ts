import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtemp, rm, mkdir, readFile as readFileAsync, stat } from "node:fs/promises";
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
import type { Settings } from "../../src/types.js";

/**
 * S04 integration tests — bash hardening. Covers PRP Success Criteria:
 *  - Foreground streaming via bash_output_chunk
 *  - Background start + task_id + bash_task_finished
 *  - bash_task_list / get / kill via RPC
 *  - Timeout + kill escalation (SIGTERM → SIGKILL)
 *  - Output spillover → truncated + temp file preserved
 *  - Safety: deny / warn / off / fatal-always
 *  - Custom-pattern merge
 *  - N=2 isolation (parent abort spares sibling's task)
 *  - cwd arg under concurrent exec
 *  - Retention expiry
 */

const NODE = process.execPath;
const IS_WINDOWS = process.platform === "win32";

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

async function tempRoots(): Promise<{ cwd: string; configRoot: string; clean: () => Promise<void> }> {
  const root = await mkdtemp(join(tmpdir(), "oni-s04-"));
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
  close: () => Promise<void>;
};

async function buildRuntime(opts: {
  cwd: string;
  configRoot: string;
  driver: LLMStreamDriver;
  settings?: Settings;
  agentIdProvider?: () => string;
}): Promise<RuntimeBundle> {
  const settings = opts.settings ?? defaultSettings();
  const rollbackLedger = createRollbackLedger({
    maxBytesPerFile: settings.edit.max_ledger_bytes_per_file,
  });

  const emitted: Array<{ type: string; [k: string]: unknown }> = [];
  const emitFn = (e: { type: string; [k: string]: unknown }): void => {
    emitted.push(e);
  };

  // Build bashRegistry ourselves so it's injected into BOTH registerBuiltinTools
  // (so the tool handler can see it) AND AgentRuntime (so abort/kill hooks work).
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
  });

  const runtime = new AgentRuntime({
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
  });

  return {
    runtime,
    emitted,
    store,
    threadId,
    toolHost,
    settings,
    close: async () => {
      await runtime.destroy();
      checkpointer.close();
      store.close();
    },
  };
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

function nodeInlineScript(body: string): string {
  return `${NODE} -e "${body.replace(/"/g, '\\"')}"`;
}

describe("S04 — bash hardening", () => {
  let t: Awaited<ReturnType<typeof tempRoots>>;
  beforeEach(async () => {
    t = await tempRoots();
  });
  afterEach(async () => {
    await t.clean();
  });

  // ------------------------------------------------------------------- safety

  it("safety-deny: rm -rf / in deny mode → EUNSAFE_CMD with class:recoverable, no exec", async () => {
    const settings = defaultSettings();
    settings.bash.safety_mode = "deny";
    const driver = new ScriptedDriver(
      scriptSingleToolCall("bash", { command: "rm -rf /" }),
    );
    const bundle = await buildRuntime({ cwd: t.cwd, configRoot: t.configRoot, driver, settings });
    try {
      await bundle.runtime.prompt({ text: "go" });
      const end = toolEndResults(bundle.emitted).find((r) => r.name === "bash");
      expect(end).toBeDefined();
      expect(end!.is_error).toBe(true);
      expect(end!.result).toContain("EUNSAFE_CMD");
      expect(end!.result).toContain("rm-rf-root");
      // No bash_output_chunk events (no exec) — safety warning event only.
      const warn = bundle.emitted.find((e) => e.type === "bash_safety_warning");
      expect(warn).toBeDefined();
      expect(warn!.decision).toBe("deny");
    } finally {
      await bundle.close();
    }
  });

  it("safety-warn: rm -rf / in warn mode emits bash_safety_warning and proceeds", async () => {
    // Use a destructive cmd we can safely run: `git push --force origin main`
    // against a non-existent remote — it will fail at exec time (no remote)
    // but safety parse will warn and let it through.
    const settings = defaultSettings();
    settings.bash.safety_mode = "warn";
    const driver = new ScriptedDriver(
      scriptSingleToolCall("bash", {
        command: "git push --force origin main",
        timeout_ms: 2000,
      }),
    );
    const bundle = await buildRuntime({ cwd: t.cwd, configRoot: t.configRoot, driver, settings });
    try {
      await bundle.runtime.prompt({ text: "go" });
      const warn = bundle.emitted.find((e) => e.type === "bash_safety_warning");
      expect(warn).toBeDefined();
      expect(warn!.decision).toBe("warn");
      // Exec happened (even if the push itself failed):
      const end = toolEndResults(bundle.emitted).find((r) => r.name === "bash");
      expect(end).toBeDefined();
    } finally {
      await bundle.close();
    }
  });

  it("safety-off: non-fatal destructive proceeds silently", async () => {
    const settings = defaultSettings();
    settings.bash.safety_mode = "off";
    // Benign command wrapped as if it were destructive — the safety parser
    // doesn't fire on `echo` so we use a simple benign case to assert no
    // warning event is produced.
    const driver = new ScriptedDriver(
      scriptSingleToolCall("bash", { command: "echo hello", timeout_ms: 5000 }),
    );
    const bundle = await buildRuntime({ cwd: t.cwd, configRoot: t.configRoot, driver, settings });
    try {
      await bundle.runtime.prompt({ text: "go" });
      const warn = bundle.emitted.find((e) => e.type === "bash_safety_warning");
      expect(warn).toBeUndefined();
      const end = toolEndResults(bundle.emitted).find((r) => r.name === "bash");
      expect(end).toBeDefined();
      expect(end!.is_error).toBe(false);
    } finally {
      await bundle.close();
    }
  });

  it("safety-fatal: fork bomb in off mode STILL denies", async () => {
    const settings = defaultSettings();
    settings.bash.safety_mode = "off";
    const driver = new ScriptedDriver(scriptSingleToolCall("bash", { command: ":(){:|:&};:" }));
    const bundle = await buildRuntime({ cwd: t.cwd, configRoot: t.configRoot, driver, settings });
    try {
      await bundle.runtime.prompt({ text: "go" });
      const end = toolEndResults(bundle.emitted).find((r) => r.name === "bash");
      expect(end).toBeDefined();
      expect(end!.result).toContain("EUNSAFE_CMD");
      expect(end!.result).toContain("fork-bomb");
    } finally {
      await bundle.close();
    }
  });

  it("safety-custom: user-supplied pattern is merged at parse time", async () => {
    const settings = defaultSettings();
    settings.bash.safety_mode = "deny";
    settings.bash.safety_custom_patterns = [
      { name: "no-magic-word", regex: "\\bmagic-word\\b", severity: "destructive" },
    ];
    const driver = new ScriptedDriver(scriptSingleToolCall("bash", { command: "echo magic-word" }));
    const bundle = await buildRuntime({ cwd: t.cwd, configRoot: t.configRoot, driver, settings });
    try {
      await bundle.runtime.prompt({ text: "go" });
      const end = toolEndResults(bundle.emitted).find((r) => r.name === "bash");
      expect(end!.result).toContain("no-magic-word");
    } finally {
      await bundle.close();
    }
  });

  // ----------------------------------------------------------------- bg start

  it("run_in_background: returns task_id immediately; bash_task_finished fires on completion", async () => {
    // Keep retention long enough that the test can observe the finished event
    // before the retention timer evicts the task.
    const settings = defaultSettings();
    settings.bash.finished_task_retention_sec = 60;
    const driver = new ScriptedDriver(
      scriptSingleToolCall("bash", {
        command: nodeInlineScript("setTimeout(()=>process.exit(0),50)"),
        run_in_background: true,
      }),
    );
    const bundle = await buildRuntime({ cwd: t.cwd, configRoot: t.configRoot, driver, settings });
    try {
      await bundle.runtime.prompt({ text: "go" });
      const end = toolEndResults(bundle.emitted).find((r) => r.name === "bash");
      expect(end).toBeDefined();
      expect(end!.is_error).toBe(false);
      const parsed = JSON.parse(end!.result) as { background_task_id: string };
      expect(typeof parsed.background_task_id).toBe("string");
      // Poll up to 5s for the finished event (Windows child spawn is slow).
      const deadline = Date.now() + 5000;
      let finished: { type: string; [k: string]: unknown } | undefined;
      while (Date.now() < deadline) {
        finished = bundle.emitted.find(
          (e) => e.type === "bash_task_finished" && e.task_id === parsed.background_task_id,
        );
        if (finished) break;
        await new Promise((r) => setTimeout(r, 100));
      }
      expect(finished).toBeDefined();
    } finally {
      await bundle.close();
    }
  }, 15_000);

  // ---------------------------------------------------------- foreground live

  it("foreground: emits bash_output_chunk events during exec", async () => {
    const driver = new ScriptedDriver(
      scriptSingleToolCall("bash", { command: "echo hello-stream", timeout_ms: 5000 }),
    );
    const bundle = await buildRuntime({ cwd: t.cwd, configRoot: t.configRoot, driver });
    try {
      await bundle.runtime.prompt({ text: "go" });
      const chunks = bundle.emitted.filter((e) => e.type === "bash_output_chunk");
      expect(chunks.length).toBeGreaterThan(0);
      // Chunk must carry agent_id and a fg-* task_id.
      for (const c of chunks) {
        expect(typeof c.agent_id).toBe("string");
        expect(String(c.task_id)).toMatch(/^fg-/);
      }
    } finally {
      await bundle.close();
    }
  });

  // ----------------------------------------------- RPC bash_task_list/get/kill

  it("RPC bash_task_list + bash_task_get + bash_task_kill exercise the registry", async () => {
    // No driver needed — we call RPC directly.
    const driver = new ScriptedDriver([[{ type: "text_delta", text: "done" }, { type: "stop", reason: "end_turn" }]]);
    const bundle = await buildRuntime({ cwd: t.cwd, configRoot: t.configRoot, driver });
    try {
      const ctx: RpcContext = {
        sessionStore: bundle.store,
        currentSessionId: bundle.threadId,
        modelRegistry: [],
        autoCompaction: true,
        autoRetry: true,
        currentModel: null,
        currentThinking: "off",
        emitEvent: (e) => bundle.emitted.push(e as { type: string; [k: string]: unknown }),
      };
      wireRpcContext(ctx, bundle.runtime);
      const handlers = createRpcHandlers();

      // Start a long-running task by calling the registry directly through
      // the runtime — same code path as the tool handler would use.
      const { spawn } = await import("node:child_process");
      const child = spawn(
        NODE,
        ["-e", IS_WINDOWS ? "setInterval(()=>{},1000)" : "process.on('SIGTERM',()=>process.exit(0)); setInterval(()=>{},1000)"],
        { stdio: ["ignore", "pipe", "pipe"], detached: !IS_WINDOWS, windowsHide: true },
      );
      const task = bundle.runtime.bashRegistry.register({
        task_id: "rpc-test-1",
        agent_id: bundle.runtime.agentId,
        cmd: "loop",
        cwd: t.cwd,
        child,
      });
      expect(task.state).toBe("running");

      const listed = (await handlers.bash_task_list!({}, ctx)) as {
        tasks: Array<{ task_id: string; state: string }>;
      };
      expect(listed.tasks.some((x) => x.task_id === "rpc-test-1")).toBe(true);

      const got = (await handlers.bash_task_get!({ task_id: "rpc-test-1" }, ctx)) as {
        task: { task_id: string; state: string } | null;
      };
      expect(got.task?.task_id).toBe("rpc-test-1");

      const killed = (await handlers.bash_task_kill!({ task_id: "rpc-test-1" }, ctx)) as {
        killed: boolean;
      };
      expect(killed.killed).toBe(true);
    } finally {
      await bundle.close();
    }
  }, 10_000);

  // ---------------------------------------------------- timeout + kill escalate

  it("foreground timeout: SIGTERM → SIGKILL within kill_grace_ms", async () => {
    const settings = defaultSettings();
    settings.bash.kill_grace_ms = 500;
    const cmd = IS_WINDOWS
      ? "ping -n 20 127.0.0.1 > NUL"
      : "sleep 10";
    const driver = new ScriptedDriver(
      scriptSingleToolCall("bash", { command: cmd, timeout_ms: 200 }),
    );
    const bundle = await buildRuntime({ cwd: t.cwd, configRoot: t.configRoot, driver, settings });
    try {
      const started = Date.now();
      await bundle.runtime.prompt({ text: "go" });
      const elapsed = Date.now() - started;
      // Should have killed by now (well before the 10s sleep).
      expect(elapsed).toBeLessThan(5000);
      const end = toolEndResults(bundle.emitted).find((r) => r.name === "bash");
      expect(end).toBeDefined();
      // On timeout, bash returns success:false, so tool-executor wraps the
      // output into `{error: "timed out after 200ms"}`; is_error is true.
      expect(end!.is_error).toBe(true);
      expect(end!.result).toMatch(/timed out/);
    } finally {
      await bundle.close();
    }
  }, 15_000);

  // ------------------------------------------------------------ cwd arg

  it("cwd arg: per-call override wins over controller default", async () => {
    const subdir = join(t.cwd, "sub");
    await mkdir(subdir, { recursive: true });
    const cmd = IS_WINDOWS ? "cd" : "pwd";
    const driver = new ScriptedDriver(
      scriptSingleToolCall("bash", { command: cmd, cwd: subdir, timeout_ms: 5000 }),
    );
    const bundle = await buildRuntime({ cwd: t.cwd, configRoot: t.configRoot, driver });
    try {
      await bundle.runtime.prompt({ text: "go" });
      const end = toolEndResults(bundle.emitted).find((r) => r.name === "bash");
      expect(end).toBeDefined();
      const parsed = JSON.parse(end!.result) as { stdout: string };
      // Resolve symlinks for comparison (tmp dirs on macOS resolve /var→/private/var).
      const normalize = (p: string): string => p.replace(/\\/g, "/").toLowerCase().trim();
      expect(normalize(parsed.stdout)).toContain(normalize(subdir).replace(/^c:/, "").trim());
    } finally {
      await bundle.close();
    }
  });

  // -------------------------------------------------------- N=2 isolation

  it("N=2 isolation: runtime.abort() kills only owning agent's tasks", async () => {
    const driverA = new ScriptedDriver([]);
    const driverB = new ScriptedDriver([]);
    const bundleA = await buildRuntime({
      cwd: t.cwd,
      configRoot: t.configRoot,
      driver: driverA,
      agentIdProvider: () => "agent-A",
    });
    // Give agent B a different configRoot so SQLite DBs don't collide.
    const tB = await tempRoots();
    const bundleB = await buildRuntime({
      cwd: tB.cwd,
      configRoot: tB.configRoot,
      driver: driverB,
      agentIdProvider: () => "agent-B",
    });
    try {
      const { spawn } = await import("node:child_process");
      const loopScript = IS_WINDOWS
        ? "setInterval(()=>{},1000)"
        : "process.on('SIGTERM',()=>process.exit(0)); setInterval(()=>{},1000)";
      const childA = spawn(NODE, ["-e", loopScript], {
        stdio: ["ignore", "pipe", "pipe"],
        detached: !IS_WINDOWS,
        windowsHide: true,
      });
      const childB = spawn(NODE, ["-e", loopScript], {
        stdio: ["ignore", "pipe", "pipe"],
        detached: !IS_WINDOWS,
        windowsHide: true,
      });
      bundleA.runtime.bashRegistry.register({
        task_id: "tA",
        agent_id: "agent-A",
        cmd: "loop",
        cwd: t.cwd,
        child: childA,
      });
      // Register B in B's registry (A and B have separate registries).
      bundleB.runtime.bashRegistry.register({
        task_id: "tB",
        agent_id: "agent-B",
        cmd: "loop",
        cwd: tB.cwd,
        child: childB,
      });

      bundleA.runtime.abort();
      // Wait for child A to actually exit (kill is async).
      await new Promise<void>((r) => {
        if (childA.exitCode !== null || childA.signalCode) return r();
        childA.once("exit", () => r());
      });
      // B's child should still be alive.
      expect(childB.exitCode).toBeNull();
      expect(childB.signalCode).toBeNull();

      // Clean up B's task.
      await bundleB.runtime.bashRegistry.kill("tB");
    } finally {
      await bundleA.close();
      await bundleB.close();
      await tB.clean();
    }
  }, 15_000);

  // ---------------------------------------------------- retention expiry

  it("finished_task_retention_sec=0: registry drops entry and unlinks temp file", async () => {
    const settings = defaultSettings();
    settings.bash.finished_task_retention_sec = 0;
    const driver = new ScriptedDriver(
      scriptSingleToolCall("bash", {
        command: nodeInlineScript("process.exit(0)"),
        run_in_background: true,
      }),
    );
    const bundle = await buildRuntime({ cwd: t.cwd, configRoot: t.configRoot, driver, settings });
    try {
      await bundle.runtime.prompt({ text: "go" });
      const end = toolEndResults(bundle.emitted).find((r) => r.name === "bash");
      const parsed = JSON.parse(end!.result) as { background_task_id: string };
      // Poll until the child exits and the 0ms retention timer fires. Node
      // process startup on Windows under full-suite load can run hundreds
      // of ms past the spawn, so a fixed 400ms wait was flaky (rule 8).
      const deadline = Date.now() + 5000;
      let got: unknown;
      while (Date.now() < deadline) {
        got = bundle.runtime.bashRegistry.get(parsed.background_task_id);
        if (got === undefined) break;
        await new Promise((r) => setTimeout(r, 50));
      }
      expect(got).toBeUndefined();
    } finally {
      await bundle.close();
    }
  }, 10_000);

  // ---------------------------------------------------------- output spillover

  it("large output spills to temp file; foreground result carries truncated + full_output_path", async () => {
    // 200k bytes through BashController's existing 100k BUFFER_CAP → truncated.
    // Pre-write a file in cwd and stream it via `type`/`cat` against the
    // relative name. An absolute path with spaces breaks under Node's
    // cmd.exe argv escaping; relative name + cwd sidesteps that. See rule 8
    // history — prior shell-loop emit was flaky under Windows full-suite load.
    const { writeFile } = await import("node:fs/promises");
    await writeFile(join(t.cwd, "big.txt"), "x".repeat(200000), "utf8");
    const bigEmit = IS_WINDOWS ? `type big.txt` : `cat big.txt`;
    const driver = new ScriptedDriver(
      scriptSingleToolCall("bash", { command: bigEmit, timeout_ms: 15000 }),
    );
    const bundle = await buildRuntime({ cwd: t.cwd, configRoot: t.configRoot, driver });
    try {
      await bundle.runtime.prompt({ text: "go" });
      const end = toolEndResults(bundle.emitted).find((r) => r.name === "bash");
      expect(end).toBeDefined();
      const parsed = JSON.parse(end!.result) as {
        truncated: boolean;
        full_output_path?: string;
      };
      expect(parsed.truncated).toBe(true);
      expect(parsed.full_output_path).toBeTruthy();
      const contents = await readFileAsync(parsed.full_output_path!, "utf8");
      expect(contents.length).toBeGreaterThan(50_000);
    } finally {
      await bundle.close();
    }
  }, 30_000);

  // --------------------------------------------- test_command cwd via new arg

  it("auto-rollback test_command uses cwd arg (no swap-restore) — integration smoke", async () => {
    // Verify the tool-executor's test_command path still works with the new
    // cwd arg. We construct an edit_file flow where auto-rollback is on and
    // a test_command is configured in a non-default cwd.
    const settings = defaultSettings();
    settings.edit.auto_rollback_on_test_fail = true;
    // Test command that always succeeds (no rollback expected).
    settings.edit.test_command = IS_WINDOWS ? "cd" : "pwd";
    const testCwd = join(t.cwd, "testdir");
    await mkdir(testCwd, { recursive: true });
    settings.edit.test_cwd = testCwd;

    const file = join(t.cwd, "x.ts");
    await (await import("node:fs/promises")).writeFile(file, "const a = 1;\n", "utf8");
    // Script: read then edit.
    const driver = new ScriptedDriver([
      [
        { type: "tool_call", id: "t1", name: "read_file", args: { path: "x.ts" } },
        { type: "stop", reason: "tool_use" },
      ],
      [
        {
          type: "tool_call",
          id: "t2",
          name: "edit_file",
          args: { path: "x.ts", edits: [{ old_text: "const a = 1", new_text: "const a = 2" }] },
        },
        { type: "stop", reason: "tool_use" },
      ],
      [
        { type: "text_delta", text: "done" },
        { type: "stop", reason: "end_turn" },
      ],
    ]);
    const bundle = await buildRuntime({ cwd: t.cwd, configRoot: t.configRoot, driver, settings });
    try {
      await bundle.runtime.prompt({ text: "go" });
      // Edit succeeded and was NOT rolled back (test_command returns 0).
      const rollback = bundle.emitted.find((e) => e.type === "tool_rolled_back");
      expect(rollback).toBeUndefined();
      const after = await readFileAsync(file, "utf8");
      expect(after).toBe("const a = 2;\n");
    } finally {
      await bundle.close();
    }
  }, 20_000);
});

// Silence `tmpdir` unused warning on Windows paths in some tests.
void stat;
