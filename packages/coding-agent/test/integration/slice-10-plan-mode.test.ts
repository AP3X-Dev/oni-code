import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtemp, rm, mkdir, writeFile, readFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DriverEvent, DriverRequest, LLMStreamDriver } from "../../src/llm-driver.js";
import { SessionStore } from "../../src/session-store.js";
import { ToolHost } from "../../src/tool-host.js";
import { registerBuiltinTools } from "../../src/tools/index.js";
import { compileCodingAgentGraph } from "../../src/graph.js";
import { AgentRuntime } from "../../src/runtime.js";
import { defaultSettings } from "../../src/defaults.js";
import { createPermissionManager, type PermissionManager } from "../../src/permissions/manager.js";
import { readPlanFile } from "../../src/plan-mode/plan-file.js";
import { createRollbackLedger } from "../../src/rollback-ledger.js";
import type { PermissionDecision, Settings } from "../../src/types.js";

/**
 * S10 integration tests — plan mode + rollback end-to-end via the
 * tool-executor node, real PermissionManager, real SessionStore, real
 * rollback ledger, scripted drivers.
 */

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

function toolCallScript(calls: Array<{ id: string; name: string; args: Record<string, unknown> }>): Array<
  (req: DriverRequest) => AsyncIterable<DriverEvent>
> {
  return calls.map(
    (c) =>
      async function* (_req: DriverRequest): AsyncIterable<DriverEvent> {
        yield { type: "tool_call", id: c.id, name: c.name, args: c.args };
        yield { type: "stop", reason: "tool_use" };
      },
  );
}

async function tempRoots(): Promise<{ cwd: string; configRoot: string; clean: () => Promise<void> }> {
  const root = await mkdtemp(join(tmpdir(), "oni-s10-int-"));
  const cwd = join(root, "project");
  const configRoot = join(root, "configRoot");
  await mkdir(cwd, { recursive: true });
  await mkdir(configRoot, { recursive: true });
  return { cwd, configRoot, clean: () => rm(root, { recursive: true, force: true }) };
}

type Bundle = {
  runtime: AgentRuntime;
  pm: PermissionManager;
  emitted: Array<{ type: string; [k: string]: unknown }>;
  store: SessionStore;
  threadId: string;
  settings: Settings;
  close: () => Promise<void>;
};

async function buildRuntime(opts: {
  cwd: string;
  configRoot: string;
  driver: LLMStreamDriver;
  settings?: Settings;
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
  registerBuiltinTools(toolHost, {
    cwd: opts.cwd,
    rollbackLedger,
    planModeRuntime: () => runtimeRef.current,
    planModeGetSettings: () => settings,
  });
  const dbPath = join(opts.configRoot, "sessions.db");
  const store = new SessionStore(dbPath);
  const threadId = store.create({ cwd: opts.cwd, model: "mock" }).id;
  const emitted: Array<{ type: string; [k: string]: unknown }> = [];
  const emitFn = (e: unknown): void => emitted.push(e as { type: string; [k: string]: unknown });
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
  });
  runtimeRef.current = runtime;
  return {
    runtime,
    pm,
    emitted,
    store,
    threadId,
    settings,
    close: async () => {
      await runtime.destroy();
      checkpointer.close();
      store.close();
    },
  };
}

describe("S10 — plan mode integration", () => {
  let t: Awaited<ReturnType<typeof tempRoots>>;
  beforeEach(async () => {
    t = await tempRoots();
  });
  afterEach(async () => {
    await t.clean();
  });

  it("SC#1: EnterPlanMode tool switches mode, writes plan file, and emits plan_mode_entered", async () => {
    const scripts = toolCallScript([
      { id: "call-1", name: "EnterPlanMode", args: {} },
    ]);
    const b = await buildRuntime({
      cwd: t.cwd,
      configRoot: t.configRoot,
      driver: new ScriptedDriver(scripts),
    });
    try {
      await b.runtime.prompt({ text: "enter plan mode" });
      expect(b.pm.getMode()).toBe("plan");
      expect(b.emitted.some((e) => e.type === "plan_mode_entered")).toBe(true);
      const parsed = await readPlanFile(join(t.cwd, ".oni", "plan.md"));
      expect(parsed).not.toBeNull();
      expect(parsed!.metadata.status).toBe("drafting");
      // Starts the plan_mode_start session entry.
      const entries = b.store.entries(b.threadId);
      expect(entries.some((e) => e.kind === "plan_mode_start")).toBe(true);
    } finally {
      await b.close();
    }
  });

  it("SC#3: write_file during plan mode is denied with exit-plan guidance", async () => {
    const filePath = join(t.cwd, "out.txt");
    const scripts = toolCallScript([
      { id: "call-1", name: "EnterPlanMode", args: {} },
      { id: "call-2", name: "write_file", args: { path: filePath, content: "hello" } },
    ]);
    const b = await buildRuntime({
      cwd: t.cwd,
      configRoot: t.configRoot,
      driver: new ScriptedDriver(scripts),
    });
    try {
      await b.runtime.prompt({ text: "enter plan and try write" });
      // The denial should land in a permission_denied event or a tool result with error.
      await expect(stat(filePath)).rejects.toThrow();
      // Permission_denied event carries exit-plan guidance.
      const denied = b.emitted.find((e) => e.type === "permission_denied");
      expect(denied).toBeDefined();
      expect(String(denied!.reason ?? "")).toContain("ExitPlanMode");
    } finally {
      await b.close();
    }
  });

  it("SC#4: edit_file on .oni/plan.md during plan mode is allowed", async () => {
    // Seed the plan file via EnterPlanMode, then have the driver call edit_file
    // on .oni/plan.md to replace a known string. Freshness off so the test
    // doesn't have to script a read_file first (S03 strict guard is not the
    // concern of S10).
    const settings = defaultSettings();
    settings.edit.freshness_mode = "off";
    const scripts = toolCallScript([
      { id: "call-1", name: "EnterPlanMode", args: {} },
      {
        id: "call-2",
        name: "edit_file",
        args: {
          path: join(t.cwd, ".oni", "plan.md"),
          edits: [{ old_text: "<describe the plan here>", new_text: "describe me" }],
        },
      },
    ]);
    const b = await buildRuntime({
      cwd: t.cwd,
      configRoot: t.configRoot,
      driver: new ScriptedDriver(scripts),
      settings,
    });
    try {
      await b.runtime.prompt({ text: "enter plan and edit" });
      const content = await readFile(join(t.cwd, ".oni", "plan.md"), "utf8");
      expect(content).toContain("describe me");
      expect(content).not.toContain("<describe the plan here>");
      // No permission_denied for the edit.
      const denied = b.emitted.find(
        (e) => e.type === "permission_denied" && String(e.tool ?? "") === "edit_file",
      );
      expect(denied).toBeUndefined();
      void writeFile; // silence unused import
    } finally {
      await b.close();
    }
  });
});
