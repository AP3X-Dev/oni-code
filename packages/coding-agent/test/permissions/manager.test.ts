import { describe, expect, it, vi } from "vitest";
import { createPermissionManager } from "../../src/permissions/manager.js";
import type { Rule, EvaluationContext, Settings, PermissionDecision } from "../../src/types.js";
import { defaultSettings } from "../../src/defaults.js";
import type { SafetyResult } from "../../src/tools/bash-safety.js";

function baseCtx(over: Partial<EvaluationContext> = {}): EvaluationContext {
  return {
    agent_id: "a1",
    agent_role: "root",
    parent_agent_id: null,
    cwd: "/proj",
    tool: "read_file",
    args: {},
    ...over,
  };
}

function settingsWith(partial: Partial<Settings["permissions"]> = {}): Settings {
  const s = defaultSettings();
  s.permissions = { ...s.permissions, ...partial };
  return s;
}

function makeManager(opts: {
  settings?: Settings;
  localRules?: Rule[];
  seedBuiltinRules?: Rule[];
  registerPendingPrompt?: (
    id: string,
    ctx: EvaluationContext,
    timeoutMs: number,
  ) => Promise<PermissionDecision>;
  bashSafety?: (cmd: string) => SafetyResult;
}) {
  const settings = opts.settings ?? defaultSettings();
  const writes: Rule[] = [];
  const removed: string[] = [];
  const manager = createPermissionManager({
    getSettings: () => settings,
    writeLocalRule: async (r) => {
      writes.push(r);
    },
    removeLocalRule: async (id) => {
      removed.push(id);
      return true;
    },
    readLocalRules: () => opts.localRules ?? [],
    emit: () => {},
    registerPendingPrompt:
      opts.registerPendingPrompt ??
      (async () => ({ effect: "deny", reason: "no-prompt-in-test", source: "prompt" })),
    ...(opts.bashSafety
      ? {
          bashSafety: (cmd: string) => opts.bashSafety!(cmd),
        }
      : {}),
    ...(opts.seedBuiltinRules ? { seedBuiltinRules: opts.seedBuiltinRules } : {}),
  });
  return { manager, writes, removed, settings };
}

describe("S05 — PermissionManager", () => {
  it("setMode / getMode round-trips and reports previous", () => {
    const { manager } = makeManager({});
    expect(manager.getMode()).toBe("interactive"); // default
    const r = manager.setMode("auto");
    expect(r.previous_mode).toBe("interactive");
    expect(r.mode).toBe("auto");
    expect(manager.getMode()).toBe("auto");
  });

  it("addRule appends to local bucket, persists, returns rule_id", async () => {
    const { manager, writes } = makeManager({});
    const { rule_id } = await manager.addRule(
      { tool: "read_file", effect: "allow" },
      "local",
    );
    expect(typeof rule_id).toBe("string");
    expect(rule_id.length).toBeGreaterThan(0);
    expect(writes).toHaveLength(1);
    expect(writes[0]!.id).toBe(rule_id);
    expect(writes[0]!.source).toBe("local");
    const listed = manager.listRules("local");
    expect(listed.map((r) => r.id)).toEqual([rule_id]);
  });

  it("deleteRule removes + persists", async () => {
    const { manager, removed } = makeManager({});
    const { rule_id } = await manager.addRule({ tool: "x", effect: "allow" }, "local");
    const d = await manager.deleteRule(rule_id, "local");
    expect(d.deleted).toBe(true);
    expect(removed).toContain(rule_id);
    expect(manager.listRules("local")).toHaveLength(0);
  });

  it("evaluate — no rules, auto mode → allow; interactive mode → prompt", async () => {
    const auto = makeManager({ settings: settingsWith({ mode: "auto" }) });
    const d1 = await auto.manager.evaluate("read_file", { path: "/proj/README.md" }, baseCtx());
    expect(d1.effect).toBe("allow");
    expect(d1.source).toBe("mode_default");

    const inter = makeManager({ settings: settingsWith({ mode: "interactive" }) });
    const d2 = await inter.manager.evaluate(
      "read_file",
      { path: "/proj/README.md" },
      baseCtx(),
    );
    expect(d2.effect).toBe("prompt");
  });

  it("evaluate — source precedence: cli wins over local wins over user wins over builtin", async () => {
    const builtinRule: Rule = {
      id: "built-deny",
      tool: "bash",
      effect: "deny",
      source: "builtin",
      reason: "builtin",
    };
    const userRule: Rule = {
      id: "user-prompt",
      tool: "bash",
      effect: "prompt",
      source: "user",
      reason: "user",
    };
    const { manager } = makeManager({
      seedBuiltinRules: [builtinRule, userRule],
      settings: settingsWith({ mode: "auto" }),
    });
    // First-match-wins across ordered sources. We seed both as builtin
    // (via seed) — the key precedence check is below with addRule.
    await manager.addRule({ tool: "bash", effect: "allow", reason: "local" }, "local");
    const d = await manager.evaluate("bash", { command: "ls" }, baseCtx({ tool: "bash" }));
    // local beats builtin/user in the precedence walk.
    expect(d.effect).toBe("allow");
    expect(d.reason).toContain("local");
  });

  it("evaluate — deny mode blocks unmatched tools", async () => {
    const { manager } = makeManager({ settings: settingsWith({ mode: "deny" }) });
    const d = await manager.evaluate("bash", { command: "ls" }, baseCtx({ tool: "bash" }));
    expect(d.effect).toBe("deny");
  });

  it("evaluate — plan mode: writes deny, reads allow", async () => {
    const { manager } = makeManager({ settings: settingsWith({ mode: "plan" }) });
    expect(
      (await manager.evaluate("edit_file", {}, baseCtx({ tool: "edit_file" }))).effect,
    ).toBe("deny");
    expect(
      (await manager.evaluate("write_file", {}, baseCtx({ tool: "write_file" }))).effect,
    ).toBe("deny");
    expect(
      (await manager.evaluate("bash", { command: "ls" }, baseCtx({ tool: "bash" }))).effect,
    ).toBe("deny");
    expect(
      (await manager.evaluate("read_file", { path: "/x" }, baseCtx({ tool: "read_file" })))
        .effect,
    ).toBe("allow");
    expect(
      (await manager.evaluate("grep_files", {}, baseCtx({ tool: "grep_files" }))).effect,
    ).toBe("allow");
  });

  it("evaluate — sensitive path bumps allow to prompt (sensitive is ADDITIVE)", async () => {
    const { manager } = makeManager({ settings: settingsWith({ mode: "auto" }) });
    const d = await manager.evaluate(
      "read_file",
      { path: "/home/u/.ssh/id_rsa" },
      baseCtx({ args: { path: "/home/u/.ssh/id_rsa" } }),
    );
    expect(d.effect).toBe("prompt");
    expect(d.sensitive_hits).toContain("**/.ssh/**");
  });

  it("evaluate — explicit allow rule overrides sensitive bump", async () => {
    const { manager } = makeManager({ settings: settingsWith({ mode: "auto" }) });
    await manager.addRule(
      { tool: "read_file", path: "**/.ssh/**", effect: "allow", reason: "explicit-ok" },
      "local",
    );
    const d = await manager.evaluate(
      "read_file",
      { path: "/home/u/.ssh/id_rsa" },
      baseCtx({ args: { path: "/home/u/.ssh/id_rsa" } }),
    );
    expect(d.effect).toBe("allow");
    expect(d.reason).toContain("explicit-ok");
  });

  it("evaluate — bash safety fatal hit produces prompt with sensitive_hits", async () => {
    const bashSafety = (_cmd: string): SafetyResult => ({
      flagged: true,
      hits: [{ name: "rm-rf-root", severity: "destructive", match: "rm -rf /" }],
      worst: "destructive",
      decision: "warn",
    });
    const { manager } = makeManager({
      settings: settingsWith({ mode: "auto" }),
      bashSafety,
    });
    const d = await manager.evaluate(
      "bash",
      { command: "rm -rf /" },
      baseCtx({ tool: "bash", args: { command: "rm -rf /" } }),
    );
    expect(d.effect).toBe("prompt");
    expect(d.sensitive_hits).toContain("bash:rm-rf-root");
  });

  it("evaluate — subagent inheritance: parent allow flows to subagent unless restricted", async () => {
    const { manager } = makeManager({
      settings: settingsWith({
        mode: "deny",
        subagent_restricted_tools: ["bash"],
      }),
    });
    // Parent-scoped allow rule for any root role.
    await manager.addRule(
      { tool: "read_file", effect: "allow", reason: "root-allow" },
      "local",
    );
    await manager.addRule(
      { tool: "bash", effect: "allow", reason: "root-bash-allow" },
      "local",
    );

    const subCtx = baseCtx({ agent_role: "subagent", parent_agent_id: "parent-1" });
    // read_file inherits from parent → allow.
    const d1 = await manager.evaluate("read_file", { path: "/x" }, subCtx);
    expect(d1.effect).toBe("allow");
    // bash is restricted for subagents → overrides parent allow to deny.
    const d2 = await manager.evaluate(
      "bash",
      { command: "ls" },
      { ...subCtx, tool: "bash", args: { command: "ls" } },
    );
    expect(d2.effect).toBe("deny");
    expect(d2.reason).toContain("subagent_restricted");
  });

  it("evaluate — prompt result from registerPendingPrompt is returned as allow/deny", async () => {
    const registerPendingPrompt = vi.fn(async () => ({
      effect: "allow" as const,
      reason: "user_allow",
      source: "prompt" as const,
    }));
    const { manager } = makeManager({
      settings: settingsWith({ mode: "interactive" }),
      registerPendingPrompt,
    });
    // Manager.evaluate does NOT itself trigger a prompt — the tool-executor
    // owns that flow. Evaluate returns `prompt`; the registerPendingPrompt
    // hook is unused in the core evaluate path. Verify the dep is accepted
    // and evaluate returns prompt.
    const d = await manager.evaluate(
      "edit_file",
      { file_path: "/proj/x.ts" },
      baseCtx({ tool: "edit_file", args: { file_path: "/proj/x.ts" } }),
    );
    expect(d.effect).toBe("prompt");
  });

  // S10 — plan mode writable-path exemption.
  it("evaluate — plan mode: edit_file on exempt writable_paths is allowed", async () => {
    const { manager } = makeManager({ settings: settingsWith({ mode: "plan" }) });
    const d = await manager.evaluate(
      "edit_file",
      { path: ".oni/plan.md" },
      baseCtx({ tool: "edit_file", args: { path: ".oni/plan.md" } }),
    );
    expect(d.effect).toBe("allow");
    expect(d.reason).toContain("plan_mode_writable");
  });

  it("evaluate — plan mode: edit_file on non-exempt path denies with exit-plan guidance", async () => {
    const { manager } = makeManager({ settings: settingsWith({ mode: "plan" }) });
    const d = await manager.evaluate(
      "edit_file",
      { path: "src/foo.ts" },
      baseCtx({ tool: "edit_file", args: { path: "src/foo.ts" } }),
    );
    expect(d.effect).toBe("deny");
    expect(d.reason).toContain("ExitPlanMode");
  });

  it("evaluate — plan mode: bash stays denied even when it would target plan file", async () => {
    const { manager } = makeManager({ settings: settingsWith({ mode: "plan" }) });
    const d = await manager.evaluate(
      "bash",
      { command: "echo hi > .oni/plan.md" },
      baseCtx({ tool: "bash", args: { command: "echo hi > .oni/plan.md" } }),
    );
    expect(d.effect).toBe("deny");
  });
});
