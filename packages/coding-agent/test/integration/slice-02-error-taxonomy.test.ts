import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtemp, rm, mkdir, writeFile as writeFileAsync, readFile } from "node:fs/promises";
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
import type { Settings, ToolResultClass } from "../../src/types.js";

/**
 * S02 integration tests — tool-level retry, classification halt routing,
 * auto-rollback ledger, rollback_turn RPC, N=2 concurrent runtime isolation.
 */

// Single-turn driver that emits a custom tool call then waits for the result.
// The scripts array is played back one element per `stream()` call.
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
  const root = await mkdtemp(join(tmpdir(), "oni-s02-"));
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
  close: () => Promise<void>;
};

async function buildRuntime(opts: {
  cwd: string;
  configRoot: string;
  driver: LLMStreamDriver;
  settings?: Settings;
  agentIdProvider?: () => string;
  extraTools?: (toolHost: ToolHost) => void;
}): Promise<RuntimeBundle> {
  const settings = opts.settings ?? defaultSettings();
  const rollbackLedger = createRollbackLedger({
    maxBytesPerFile: settings.edit.max_ledger_bytes_per_file,
  });
  const toolHost = new ToolHost();
  const { bashController } = registerBuiltinTools(toolHost, {
    cwd: opts.cwd,
    rollbackLedger,
  });
  opts.extraTools?.(toolHost);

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

  const emitted: Array<{ type: string; [k: string]: unknown }> = [];
  const runtime = new AgentRuntime({
    compiled: compiled as unknown as import("../../src/runtime.js").CompiledGraphLike,
    threadId,
    emit: (e) => emitted.push(e as { type: string; [k: string]: unknown }),
    settings,
    skills: [],
    sessionStore: store,
    checkpointer,
    loopDetector,
    rollbackLedger,
    cwd: opts.cwd,
    ...(opts.agentIdProvider ? { agentIdProvider: opts.agentIdProvider } : {}),
  });

  return {
    runtime,
    emitted,
    store,
    threadId,
    toolHost,
    close: async () => {
      checkpointer.close();
      store.close();
    },
  };
}

describe("S02 — tool error taxonomy + auto-rollback", () => {
  let t: Awaited<ReturnType<typeof tempRoots>>;
  beforeEach(async () => {
    t = await tempRoots();
  });
  afterEach(async () => {
    await t.clean();
  });

  it('retries when a handler returns class:"transient" and succeeds on a later attempt', async () => {
    // The model asks once for "flaky_tool"; the tool is transient twice then succeeds.
    const driver = new ScriptedDriver([
      [
        { type: "tool_call", id: "t1", name: "flaky_tool", args: {} },
        { type: "stop", reason: "tool_use" },
      ],
      [
        { type: "text_delta", text: "done" },
        { type: "stop", reason: "end_turn" },
      ],
    ]);
    let attempts = 0;
    const bundle = await buildRuntime({
      cwd: t.cwd,
      configRoot: t.configRoot,
      driver,
      extraTools: (toolHost) => {
        toolHost.register(
          "flaky_tool",
          async () => {
            attempts += 1;
            if (attempts < 3) {
              return {
                tool_name: "flaky_tool",
                success: false,
                output: "",
                error: "temporary lock",
                class: "transient" as ToolResultClass,
              };
            }
            return { tool_name: "flaky_tool", success: true, output: '{"ok":1}' };
          },
          { description: "flaky", parameters: { type: "object", properties: {}, additionalProperties: false } },
        );
      },
    });
    try {
      await bundle.runtime.prompt({ text: "go" });

      expect(attempts).toBe(3); // first 2 transient, 3rd ok
      const retries = bundle.emitted.filter((e) => e.type === "tool_retry");
      expect(retries.length).toBe(2);
      // Turn completes normally (no halt).
      const halt = bundle.emitted.find((e) => e.type === "turn_halted");
      expect(halt).toBeUndefined();
      const turnEnd = [...bundle.emitted].reverse().find((e) => e.type === "turn_end");
      expect(turnEnd?.stop_reason).toBe("end_turn");
    } finally {
      await bundle.close();
    }
  });

  it('does NOT retry when a handler returns class:"recoverable" — model sees error and continues', async () => {
    const driver = new ScriptedDriver([
      [
        { type: "tool_call", id: "t1", name: "bad_tool", args: {} },
        { type: "stop", reason: "tool_use" },
      ],
      [
        { type: "text_delta", text: "ok, giving up" },
        { type: "stop", reason: "end_turn" },
      ],
    ]);
    let attempts = 0;
    const bundle = await buildRuntime({
      cwd: t.cwd,
      configRoot: t.configRoot,
      driver,
      extraTools: (toolHost) => {
        toolHost.register(
          "bad_tool",
          async () => {
            attempts += 1;
            return {
              tool_name: "bad_tool",
              success: false,
              output: "",
              error: "it failed",
              // default class → "recoverable" (no retry)
            };
          },
          { description: "bad", parameters: { type: "object", properties: {}, additionalProperties: false } },
        );
      },
    });
    try {
      await bundle.runtime.prompt({ text: "go" });

      expect(attempts).toBe(1);
      expect(bundle.emitted.find((e) => e.type === "tool_retry")).toBeUndefined();
      expect(bundle.emitted.find((e) => e.type === "turn_halted")).toBeUndefined();
    } finally {
      await bundle.close();
    }
  });

  it('halts the turn when a handler throws an unrecoverable error (EACCES directory)', async () => {
    const driver = new ScriptedDriver([
      [
        { type: "tool_call", id: "t1", name: "fatal_tool", args: {} },
        { type: "stop", reason: "tool_use" },
      ],
    ]);
    const bundle = await buildRuntime({
      cwd: t.cwd,
      configRoot: t.configRoot,
      driver,
      extraTools: (toolHost) => {
        toolHost.register(
          "fatal_tool",
          async () => {
            throw new Error("EACCES: permission denied, open directory '/root'");
          },
          { description: "fatal", parameters: { type: "object", properties: {}, additionalProperties: false } },
        );
      },
    });
    try {
      await bundle.runtime.prompt({ text: "go" });

      const halt = bundle.emitted.find((e) => e.type === "turn_halted");
      expect(halt, "expected a turn_halted event").toBeDefined();
      expect(halt?.reason).toBe("unrecoverable_error");
      const detail = halt?.detail as { tool?: string; class?: string };
      expect(detail?.tool).toBe("fatal_tool");
      expect(detail?.class).toBe("unrecoverable");

      // Persisted halt entry with the unrecoverable reason.
      const entries = bundle.store.entries(bundle.threadId);
      const haltEntry = entries.find((e) => e.kind === "halt");
      expect(haltEntry).toBeDefined();
      expect(haltEntry?.payload.reason).toBe("unrecoverable_error");

      const turnEnd = [...bundle.emitted].reverse().find((e) => e.type === "turn_end");
      expect(turnEnd?.stop_reason).toBe("unrecoverable_error");
    } finally {
      await bundle.close();
    }
  });

  // -------------------------------------------------------------- auto-rollback --

  it('auto-rollback: failing test_command reverts the edit and halts with unrecoverable', async () => {
    // Seed a file on disk, have the model edit it, configure a test_command
    // that always fails (`exit 1`). Expect: file content restored, rollback
    // events fire, turn halts with class=unrecoverable.
    const filePath = join(t.cwd, "src.txt");
    await writeFileAsync(filePath, "ORIGINAL", "utf8");

    const driver = new ScriptedDriver([
      [
        {
          type: "tool_call",
          id: "e1",
          name: "edit_file",
          args: { path: "src.txt", edits: [{ old_text: "ORIGINAL", new_text: "MUTATED" }] },
        },
        { type: "stop", reason: "tool_use" },
      ],
    ]);
    const settings = defaultSettings();
    settings.edit.freshness_mode = "off";
    settings.edit.auto_rollback_on_test_fail = true;
    // Use a bash expression that's portable enough (exit 1 works on cmd/bash).
    settings.edit.test_command = "exit 1";

    const bundle = await buildRuntime({ cwd: t.cwd, configRoot: t.configRoot, driver, settings });
    try {
      await bundle.runtime.prompt({ text: "go" });

      // File restored.
      const after = await readFile(filePath, "utf8");
      expect(after).toBe("ORIGINAL");

      // tool_rolled_back fired for this file.
      const rollbacks = bundle.emitted.filter((e) => e.type === "tool_rolled_back");
      expect(rollbacks.length).toBeGreaterThanOrEqual(1);
      expect(rollbacks.some((e) => typeof e.path === "string" && (e.path as string).endsWith("src.txt"))).toBe(true);

      // Rollback session entry persisted.
      const entries = bundle.store.entries(bundle.threadId);
      const rb = entries.find((e) => e.kind === "rollback");
      expect(rb).toBeDefined();

      // Halt with unrecoverable.
      const halt = bundle.emitted.find((e) => e.type === "turn_halted");
      expect(halt?.reason).toBe("unrecoverable_error");
    } finally {
      await bundle.close();
    }
  });

  it('auto-rollback: passing test_command leaves the edit intact and emits no rollback events', async () => {
    const filePath = join(t.cwd, "src.txt");
    await writeFileAsync(filePath, "ORIGINAL", "utf8");

    const driver = new ScriptedDriver([
      [
        {
          type: "tool_call",
          id: "e1",
          name: "edit_file",
          args: { path: "src.txt", edits: [{ old_text: "ORIGINAL", new_text: "MUTATED" }] },
        },
        { type: "stop", reason: "tool_use" },
      ],
      [
        { type: "text_delta", text: "ok" },
        { type: "stop", reason: "end_turn" },
      ],
    ]);
    const settings = defaultSettings();
    settings.edit.freshness_mode = "off";
    settings.edit.auto_rollback_on_test_fail = true;
    settings.edit.test_command = "exit 0";

    const bundle = await buildRuntime({ cwd: t.cwd, configRoot: t.configRoot, driver, settings });
    try {
      await bundle.runtime.prompt({ text: "go" });

      const after = await readFile(filePath, "utf8");
      expect(after).toBe("MUTATED");

      expect(bundle.emitted.find((e) => e.type === "tool_rolled_back")).toBeUndefined();
      expect(bundle.emitted.find((e) => e.type === "turn_halted")).toBeUndefined();
    } finally {
      await bundle.close();
    }
  });

  it("rollback_turn runtime method restores the current turn's ledger on demand", async () => {
    // Drive a successful edit; after turn completes, call runtime.rollbackTurn().
    const filePath = join(t.cwd, "src.txt");
    await writeFileAsync(filePath, "ORIGINAL", "utf8");

    const driver = new ScriptedDriver([
      [
        {
          type: "tool_call",
          id: "e1",
          name: "edit_file",
          args: { path: "src.txt", edits: [{ old_text: "ORIGINAL", new_text: "MUTATED" }] },
        },
        { type: "stop", reason: "tool_use" },
      ],
      [
        { type: "text_delta", text: "done" },
        { type: "stop", reason: "end_turn" },
      ],
    ]);
    // preserve_ledger_turns=1 so the ledger survives until the next prompt().
    const settings = defaultSettings();
    settings.edit.freshness_mode = "off";
    settings.edit.preserve_ledger_turns = 1;

    const bundle = await buildRuntime({ cwd: t.cwd, configRoot: t.configRoot, driver, settings });
    try {
      await bundle.runtime.prompt({ text: "go" });

      // Mid-flight the file is mutated. Explicit rollback must revert.
      const afterEdit = await readFile(filePath, "utf8");
      expect(afterEdit).toBe("MUTATED");

      const { rolled_back_files } = await bundle.runtime.rollbackTurn({
        reason: "test-explicit",
      });
      expect(rolled_back_files.some((p) => p.endsWith("src.txt"))).toBe(true);

      const afterRollback = await readFile(filePath, "utf8");
      expect(afterRollback).toBe("ORIGINAL");

      const rollbacks = bundle.emitted.filter((e) => e.type === "tool_rolled_back");
      expect(rollbacks.some((e) => e.reason === "test-explicit")).toBe(true);
    } finally {
      await bundle.close();
    }
  });

  it("RPC rollback_turn command triggers runtime.rollbackTurn and returns the file list", async () => {
    // Build a runtime, run a successful edit, then drive the rollback via the
    // RPC handler rather than the runtime method directly.
    const { createRpcHandlers } = await import("../../src/modes/rpc.js");
    type RpcContext = import("../../src/modes/rpc.js").RpcContext;
    const { wireRpcContext } = await import("../../src/runtime.js");

    const filePath = join(t.cwd, "src.txt");
    await writeFileAsync(filePath, "ORIGINAL", "utf8");

    const driver = new ScriptedDriver([
      [
        {
          type: "tool_call",
          id: "e1",
          name: "edit_file",
          args: { path: "src.txt", edits: [{ old_text: "ORIGINAL", new_text: "MUTATED" }] },
        },
        { type: "stop", reason: "tool_use" },
      ],
      [
        { type: "text_delta", text: "done" },
        { type: "stop", reason: "end_turn" },
      ],
    ]);
    const settings = defaultSettings();
    settings.edit.freshness_mode = "off";
    settings.edit.preserve_ledger_turns = 1;

    const bundle = await buildRuntime({ cwd: t.cwd, configRoot: t.configRoot, driver, settings });
    try {
      await bundle.runtime.prompt({ text: "go" });
      expect(await readFile(filePath, "utf8")).toBe("MUTATED");

      const handlers = createRpcHandlers();
      const ctx: RpcContext = {
        sessionStore: bundle.store,
        currentSessionId: bundle.threadId,
        modelRegistry: [],
        autoCompaction: false,
        autoRetry: false,
        currentModel: null,
        currentThinking: "off",
      };
      wireRpcContext(ctx, bundle.runtime);

      const result = (await handlers.rollback_turn!({}, ctx)) as { rolled_back_files: string[] };
      expect(result.rolled_back_files.some((p) => p.endsWith("src.txt"))).toBe(true);
      expect(await readFile(filePath, "utf8")).toBe("ORIGINAL");
    } finally {
      await bundle.close();
    }
  });

  it('N=2 concurrent runtimes: rolling back A does not touch B', async () => {
    const tA = await tempRoots();
    const tB = await tempRoots();
    try {
      const fileA = join(tA.cwd, "a.txt");
      const fileB = join(tB.cwd, "b.txt");
      await writeFileAsync(fileA, "A_ORIGINAL", "utf8");
      await writeFileAsync(fileB, "B_ORIGINAL", "utf8");

      const makeDriver = () =>
        new ScriptedDriver([
          [
            {
              type: "tool_call",
              id: "e1",
              name: "edit_file",
              args: {
                path: "__FILL__",
                edits: [{ old_text: "__FILL__", new_text: "__FILL__" }],
              },
            },
            { type: "stop", reason: "tool_use" },
          ],
          [
            { type: "text_delta", text: "done" },
            { type: "stop", reason: "end_turn" },
          ],
        ]);

      // Customize args per runtime — use a thin wrapper driver.
      class TargetedDriver implements LLMStreamDriver {
        private turn = 0;
        constructor(private readonly fileName: string, private readonly oldT: string, private readonly newT: string) {}
        async *stream(): AsyncIterable<DriverEvent> {
          this.turn += 1;
          if (this.turn === 1) {
            yield {
              type: "tool_call",
              id: "e1",
              name: "edit_file",
              args: { path: this.fileName, edits: [{ old_text: this.oldT, new_text: this.newT }] },
            };
            yield { type: "stop", reason: "tool_use" };
          } else {
            yield { type: "text_delta", text: "done" };
            yield { type: "stop", reason: "end_turn" };
          }
        }
      }
      void makeDriver;

      const driverA = new TargetedDriver("a.txt", "A_ORIGINAL", "A_MUTATED");
      const driverB = new TargetedDriver("b.txt", "B_ORIGINAL", "B_MUTATED");

      const settings = defaultSettings();
    settings.edit.freshness_mode = "off";
      settings.edit.preserve_ledger_turns = 1;

      const bundleA = await buildRuntime({
        cwd: tA.cwd,
        configRoot: tA.configRoot,
        driver: driverA,
        settings,
        agentIdProvider: () => "agent-a",
      });
      const bundleB = await buildRuntime({
        cwd: tB.cwd,
        configRoot: tB.configRoot,
        driver: driverB,
        settings,
        agentIdProvider: () => "agent-b",
      });
      try {
        await Promise.all([
          bundleA.runtime.prompt({ text: "go" }),
          bundleB.runtime.prompt({ text: "go" }),
        ]);
        expect(await readFile(fileA, "utf8")).toBe("A_MUTATED");
        expect(await readFile(fileB, "utf8")).toBe("B_MUTATED");

        // Roll back A only.
        await bundleA.runtime.rollbackTurn();

        expect(await readFile(fileA, "utf8")).toBe("A_ORIGINAL");
        expect(await readFile(fileB, "utf8")).toBe("B_MUTATED"); // unaffected
      } finally {
        await bundleA.close();
        await bundleB.close();
      }
    } finally {
      await tA.clean();
      await tB.clean();
    }
  });
});
