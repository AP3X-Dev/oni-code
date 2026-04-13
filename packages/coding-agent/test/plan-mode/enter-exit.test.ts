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
import { createPermissionManager } from "../../src/permissions/manager.js";
import type { PermissionManager } from "../../src/permissions/manager.js";
import { readPlanFile } from "../../src/plan-mode/plan-file.js";
import type { EvaluationContext, PermissionDecision, Settings } from "../../src/types.js";

class EndTurnDriver implements LLMStreamDriver {
  async *stream(_req: DriverRequest): AsyncIterable<DriverEvent> {
    yield { type: "text_delta", text: "ok" };
    yield { type: "stop", reason: "end_turn" };
  }
}

async function tempRoots(): Promise<{ cwd: string; configRoot: string; clean: () => Promise<void> }> {
  const root = await mkdtemp(join(tmpdir(), "oni-s10-ee-"));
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
  settings?: Settings;
}): Promise<Bundle> {
  const toolHost = new ToolHost();
  registerBuiltinTools(toolHost, { cwd: opts.cwd });
  const dbPath = join(opts.configRoot, "sessions.db");
  const store = new SessionStore(dbPath);
  const threadId = store.create({ cwd: opts.cwd, model: "mock" }).id;
  const settings = opts.settings ?? defaultSettings();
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
  // Silence TS unused-var warnings from EvaluationContext import.
  void ({} as EvaluationContext);

  const { compiled, checkpointer } = await compileCodingAgentGraph({
    toolHost,
    driver: new EndTurnDriver(),
    cwd: opts.cwd,
    configRoot: opts.configRoot,
    modelName: "mock",
    thinkingLevel: "off",
    sessionStore: store,
    threadId,
    dbPath,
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
    cwd: opts.cwd,
    permissionManager: pm,
  });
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

describe("S10 — runtime enter/exit plan mode", () => {
  let t: Awaited<ReturnType<typeof tempRoots>>;
  let b: Bundle;
  beforeEach(async () => {
    t = await tempRoots();
    b = await buildRuntime({ cwd: t.cwd, configRoot: t.configRoot });
  });
  afterEach(async () => {
    await b.close();
    await t.clean();
  });

  it("enterPlanMode switches permission mode, writes plan file + SessionEntry, emits event, and patches state", async () => {
    const prevMode = b.pm.getMode();
    const res = await b.runtime.enterPlanMode({ plan_description: "design feature X" });
    expect(res.plan_id.length).toBeGreaterThan(0);
    expect(b.pm.getMode()).toBe("plan");
    // Plan file.
    const planPath = join(t.cwd, ".oni", "plan.md");
    const parsed = await readPlanFile(planPath);
    expect(parsed).not.toBeNull();
    expect(parsed!.metadata.plan_id).toBe(res.plan_id);
    expect(parsed!.metadata.status).toBe("drafting");
    expect(parsed!.metadata.agent_id).toBe(b.runtime.agentId);
    // SessionEntry.
    const entries = b.store.entries(b.threadId);
    const start = entries.find((e) => e.kind === "plan_mode_start");
    expect(start).toBeDefined();
    expect((start!.payload as Record<string, unknown>).plan_id).toBe(res.plan_id);
    expect((start!.payload as Record<string, unknown>).previous_mode).toBe(prevMode);
    // Event.
    expect(b.emitted.some((e) => e.type === "plan_mode_entered")).toBe(true);
    // State patch: runtime tracks active plan id + previous mode.
    expect(b.runtime.activePlanId).toBe(res.plan_id);
  });

  it("enterPlanMode twice → second call is a no-op recoverable error (EPLAN_ALREADY_ACTIVE)", async () => {
    const first = await b.runtime.enterPlanMode({});
    const before = b.store.entries(b.threadId).length;
    await expect(b.runtime.enterPlanMode({})).rejects.toThrow(/EPLAN_ALREADY_ACTIVE/);
    // No extra SessionEntry.
    expect(b.store.entries(b.threadId).length).toBe(before);
    // Mode still plan.
    expect(b.pm.getMode()).toBe("plan");
    expect(b.runtime.activePlanId).toBe(first.plan_id);
  });

  it("exitPlanMode approved: restores mode, writes plan_mode_end + anchor checkpoint, emits event", async () => {
    const { plan_id } = await b.runtime.enterPlanMode({});
    b.emitted.length = 0;
    const res = await b.runtime.exitPlanMode({ approved: true });
    expect(b.pm.getMode()).not.toBe("plan");
    expect(res.plan_id).toBe(plan_id);
    const entries = b.store.entries(b.threadId);
    const end = entries.find(
      (e) => e.kind === "plan_mode_end" && (e.payload as Record<string, unknown>).plan_id === plan_id,
    );
    expect(end).toBeDefined();
    expect((end!.payload as Record<string, unknown>).approved).toBe(true);
    // Anchor checkpoint immediately after end.
    const endIdx = entries.indexOf(end!);
    const anchor = entries[endIdx + 1];
    expect(anchor?.kind).toBe("checkpoint");
    expect((anchor!.payload as Record<string, unknown>).role).toBe("plan_execute_anchor");
    expect(b.emitted.some((e) => e.type === "plan_mode_exited" && e.approved === true)).toBe(true);
    // Plan file status updated to approved.
    const parsed = await readPlanFile(join(t.cwd, ".oni", "plan.md"));
    expect(parsed!.metadata.status).toBe("approved");
  });

  it("exitPlanMode not approved: restores mode, writes plan_mode_end, no anchor, file status=aborted", async () => {
    const { plan_id } = await b.runtime.enterPlanMode({});
    await b.runtime.exitPlanMode({ approved: false, plan_summary: "changed mind" });
    const entries = b.store.entries(b.threadId);
    const end = entries.find(
      (e) => e.kind === "plan_mode_end" && (e.payload as Record<string, unknown>).plan_id === plan_id,
    );
    expect((end!.payload as Record<string, unknown>).approved).toBe(false);
    // No anchor after this plan_mode_end.
    const endIdx = entries.indexOf(end!);
    const next = entries[endIdx + 1];
    expect(next === undefined || next.kind !== "checkpoint").toBe(true);
    const parsed = await readPlanFile(join(t.cwd, ".oni", "plan.md"));
    expect(parsed!.metadata.status).toBe("aborted");
  });

  it("exitPlanMode with no active plan → EPLAN_NOT_ACTIVE", async () => {
    await expect(b.runtime.exitPlanMode({ approved: true })).rejects.toThrow(/EPLAN_NOT_ACTIVE/);
  });

  it("N=2 isolation: parent plan mode does not affect a sibling runtime's permission manager", async () => {
    // Build sibling on a different thread; its own PermissionManager.
    const b2 = await buildRuntime({ cwd: t.cwd, configRoot: t.configRoot });
    try {
      await b.runtime.enterPlanMode({});
      expect(b.pm.getMode()).toBe("plan");
      expect(b2.pm.getMode()).not.toBe("plan");
    } finally {
      await b2.close();
    }
  });
});
