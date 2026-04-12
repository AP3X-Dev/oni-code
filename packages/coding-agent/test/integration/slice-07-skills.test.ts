import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtemp, rm, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSkillRegistry } from "../../src/skills/registry.js";
import { makeSkillTool, SKILL_TOOL_NAME } from "../../src/tools/skill.js";
import { mergeHooksWithSkills } from "../../src/skills/hooks-merge.js";
import { defaultSettings } from "../../src/defaults.js";
import { buildSystemPrompt } from "../../src/system-prompt.js";
import { makeSystemPromptCache } from "../../src/system-prompt-cache.js";
import type { Settings } from "../../src/types.js";

async function makeSkill(
  dir: string,
  name: string,
  fm: string,
  body = "body",
): Promise<void> {
  const skillDir = join(dir, name);
  await mkdir(skillDir, { recursive: true });
  await writeFile(join(skillDir, "SKILL.md"), `---\n${fm}\n---\n${body}\n`, "utf8");
}

describe("S07 — skills vertical", () => {
  let root: string;
  let configRoot: string;
  let cwd: string;
  let events: Array<{ event: string; payload: Record<string, unknown> }>;
  const emit = (event: string, payload: Record<string, unknown>): void => {
    events.push({ event, payload });
  };

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "oni-s07-int-"));
    configRoot = join(root, "config");
    cwd = join(root, "proj");
    await mkdir(join(cwd, ".oni", "skills"), { recursive: true });
    await mkdir(join(configRoot, "skills"), { recursive: true });
    events = [];
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  // ---------------------------------------------------------------------
  // T10 — Skill tool (5 cases)
  // ---------------------------------------------------------------------

  it("Skill tool returns substituted markdown + emits skill_invoked", async () => {
    await makeSkill(
      join(cwd, ".oni", "skills"),
      "greet",
      `name: greet\ndescription: say hi\narguments:\n  - name: who\n    description: whom\n    default: world`,
      "hello ${who}!",
    );
    const registry = createSkillRegistry({ configRoot, cwd, emit });
    await registry.reload(cwd);
    const tool = makeSkillTool({
      registry,
      getSettings: () => defaultSettings(),
      emitDirect: emit,
    });
    const out = await tool.handler(
      { name: "greet", args: { who: "oni" } },
      { agent_id: "a1", agent_role: "root", skill_depth: 0 },
    );
    expect(out.success).toBe(true);
    if (out.success) {
      expect(out.output).toContain("hello oni!");
      expect(out.state_delta).toEqual({ skill_depth: 1 });
    }
    expect(events.some((e) => e.event === "skill_invoked")).toBe(true);
  });

  it("Skill tool — ESKILL_NOT_FOUND", async () => {
    const registry = createSkillRegistry({ configRoot, cwd, emit });
    await registry.reload(cwd);
    const tool = makeSkillTool({
      registry,
      getSettings: () => defaultSettings(),
      emitDirect: emit,
    });
    const out = await tool.handler(
      { name: "nope" },
      { agent_id: "a1", agent_role: "root", skill_depth: 0 },
    );
    expect(out.success).toBe(false);
    if (!out.success) expect(out.error).toBe("ESKILL_NOT_FOUND");
  });

  it("Skill tool — ESKILL_ROLE_DENIED when allowedRoles excludes agent_role", async () => {
    await makeSkill(
      join(cwd, ".oni", "skills"),
      "root-only",
      "name: root-only\ndescription: privileged\nallowedRoles:\n  - root",
      "secret",
    );
    const registry = createSkillRegistry({ configRoot, cwd, emit });
    await registry.reload(cwd);
    const tool = makeSkillTool({
      registry,
      getSettings: () => defaultSettings(),
      emitDirect: emit,
    });
    const out = await tool.handler(
      { name: "root-only" },
      { agent_id: "a1", agent_role: "subagent", skill_depth: 0 },
    );
    expect(out.success).toBe(false);
    if (!out.success) expect(out.error).toBe("ESKILL_ROLE_DENIED");
  });

  it("Skill tool — ESKILL_MISSING_ARG when required arg absent", async () => {
    await makeSkill(
      join(cwd, ".oni", "skills"),
      "needs-file",
      "name: needs-file\ndescription: requires file\narguments:\n  - name: file",
      "use ${file}",
    );
    const registry = createSkillRegistry({ configRoot, cwd, emit });
    await registry.reload(cwd);
    const tool = makeSkillTool({
      registry,
      getSettings: () => defaultSettings(),
      emitDirect: emit,
    });
    const out = await tool.handler(
      { name: "needs-file", args: {} },
      { agent_id: "a1", agent_role: "root", skill_depth: 0 },
    );
    expect(out.success).toBe(false);
    if (!out.success) expect(out.error).toBe("ESKILL_MISSING_ARG");
  });

  it("Skill tool — ESKILL_DEPTH_EXCEEDED (policy_blocked) at max_invocation_depth", async () => {
    await makeSkill(
      join(cwd, ".oni", "skills"),
      "deep",
      "name: deep\ndescription: d",
      "body",
    );
    const registry = createSkillRegistry({ configRoot, cwd, emit });
    await registry.reload(cwd);
    const settings: Settings = { ...defaultSettings() };
    settings.skill_settings = { max_invocation_depth: 2, embedding_ranker: { enabled: false } };
    const tool = makeSkillTool({
      registry,
      getSettings: () => settings,
      emitDirect: emit,
    });
    // depth=2 >= max=2 → blocked (the "third nested invocation" case).
    const out = await tool.handler(
      { name: "deep" },
      { agent_id: "a1", agent_role: "root", skill_depth: 2 },
    );
    expect(out.success).toBe(false);
    if (!out.success) {
      expect(out.error).toBe("ESKILL_DEPTH_EXCEEDED");
      expect(out.class).toBe("policy_blocked");
    }
  });

  // ---------------------------------------------------------------------
  // T11 — System prompt surface + cache invalidation (2 cases)
  // ---------------------------------------------------------------------

  it("system prompt includes Available Skills section with active skills", async () => {
    await makeSkill(
      join(cwd, ".oni", "skills"),
      "alpha",
      "name: alpha\ndescription: alpha desc\nwhenToUse: when needed",
    );
    const registry = createSkillRegistry({ configRoot, cwd, emit });
    await registry.reload(cwd);
    const active = registry.activeFor({ cwd, agent_role: "root" });
    const prompt = await buildSystemPrompt({
      cwd,
      configRoot,
      settings: defaultSettings(),
      skills: [],
      tools: [],
      flags: {},
      modelName: "m",
      thinkingLevel: "off",
      activeSkillsV2: active,
    } as Parameters<typeof buildSystemPrompt>[0]);
    expect(prompt).toContain("Available Skills");
    expect(prompt).toContain("alpha");
    expect(prompt).toContain("alpha desc");
  });

  it("cache key invalidates when active skill set changes (cwd change)", async () => {
    const otherCwd = join(root, "proj2");
    await mkdir(join(otherCwd, ".oni", "skills"), { recursive: true });
    await makeSkill(
      join(cwd, ".oni", "skills"),
      "one",
      "name: one\ndescription: one",
    );
    await makeSkill(
      join(otherCwd, ".oni", "skills"),
      "two",
      "name: two\ndescription: two",
    );

    const registry = createSkillRegistry({ configRoot, cwd, emit });
    await registry.reload(cwd);

    const cache = makeSystemPromptCache();
    const base: Parameters<typeof buildSystemPrompt>[0] = {
      cwd,
      configRoot,
      settings: defaultSettings(),
      skills: [],
      tools: [],
      flags: {},
      modelName: "m",
      thinkingLevel: "off",
      activeSkillsV2: registry.activeFor({ cwd, agent_role: "root" }),
    } as Parameters<typeof buildSystemPrompt>[0];
    const firstPrompt = await cache.get(base, buildSystemPrompt);
    expect(firstPrompt).toContain("one");
    expect(cache.stats.builds).toBe(1);

    // Re-call with same active set: should be cached.
    await cache.get(base, buildSystemPrompt);
    expect(cache.stats.builds).toBe(1);

    // Now switch cwd + skill set → different fingerprint → rebuild.
    await registry.reload(otherCwd);
    const next: Parameters<typeof buildSystemPrompt>[0] = {
      ...base,
      cwd: otherCwd,
      activeSkillsV2: registry.activeFor({ cwd: otherCwd, agent_role: "root" }),
    } as Parameters<typeof buildSystemPrompt>[0];
    const secondPrompt = await cache.get(next, buildSystemPrompt);
    expect(secondPrompt).toContain("two");
    expect(cache.stats.builds).toBe(2);
  });

  // ---------------------------------------------------------------------
  // T12 — Runtime setCwd (2 cases)
  // ---------------------------------------------------------------------

  it("registry reload(newCwd) emits skills_reloaded with source counts", async () => {
    await makeSkill(join(cwd, ".oni", "skills"), "s1", "name: s1\ndescription: s1");
    const registry = createSkillRegistry({ configRoot, cwd, emit });
    events = [];
    await registry.reload(cwd);
    const reloaded = events.find((e) => e.event === "skills_reloaded");
    expect(reloaded).toBeDefined();
    expect(reloaded?.payload.active_count).toBe(1);
    expect(reloaded?.payload.cwd).toBe(cwd);
    expect((reloaded?.payload.sources as Record<string, number>).project).toBe(1);
  });

  it("setCwd use case — different cwd has different active set", async () => {
    const other = join(root, "proj-other");
    await mkdir(join(other, ".oni", "skills"), { recursive: true });
    await makeSkill(join(cwd, ".oni", "skills"), "a", "name: a\ndescription: a");
    await makeSkill(join(other, ".oni", "skills"), "b", "name: b\ndescription: b");

    const registry = createSkillRegistry({ configRoot, cwd, emit });
    await registry.reload(cwd);
    expect(registry.listAll().map((s) => s.name)).toEqual(["a"]);

    await registry.reload(other);
    expect(registry.listAll().map((s) => s.name)).toEqual(["b"]);
  });

  // ---------------------------------------------------------------------
  // T13 — Hooks merge integration (2 cases)
  // ---------------------------------------------------------------------

  it("active skill hooks flow through mergeHooksWithSkills into settings", async () => {
    await makeSkill(
      join(cwd, ".oni", "skills"),
      "h",
      `name: h\ndescription: installs hook\nhooks:\n  PreToolUse:\n    - command: from-skill`,
    );
    const registry = createSkillRegistry({ configRoot, cwd, emit });
    await registry.reload(cwd);

    const base = defaultSettings();
    base.hooks.events.PreToolUse = [{ command: "from-user" }];

    const merged = mergeHooksWithSkills(base, registry, { cwd, agent_role: "root" });
    const cmds = (merged.hooks.events.PreToolUse ?? []).map((h) => h.command);
    expect(cmds).toEqual(["from-user", "from-skill"]);
    // base untouched
    expect(base.hooks.events.PreToolUse).toEqual([{ command: "from-user" }]);
  });

  it("inactive skill (allowedRoles excludes role) contributes no hooks", async () => {
    await makeSkill(
      join(cwd, ".oni", "skills"),
      "rh",
      `name: rh\ndescription: root-only\nallowedRoles:\n  - root\nhooks:\n  PreToolUse:\n    - command: only-root`,
    );
    const registry = createSkillRegistry({ configRoot, cwd, emit });
    await registry.reload(cwd);

    const base = defaultSettings();
    const asRoot = mergeHooksWithSkills(base, registry, { cwd, agent_role: "root" });
    expect(asRoot.hooks.events.PreToolUse?.[0]?.command).toBe("only-root");

    const asSub = mergeHooksWithSkills(base, registry, { cwd, agent_role: "subagent" });
    expect(asSub.hooks.events.PreToolUse ?? []).toEqual([]);
  });

  // ---------------------------------------------------------------------
  // T12 — Runtime setCwd (2 cases)
  // ---------------------------------------------------------------------

  it("AgentRuntime.setCwd reloads registry and invalidates system-prompt cache", async () => {
    const { AgentRuntime } = await import("../../src/runtime.js");
    const { makeSystemPromptCache } = await import("../../src/system-prompt-cache.js");
    await makeSkill(join(cwd, ".oni", "skills"), "a", "name: a\ndescription: a");
    const otherCwd = join(root, "proj-sc");
    await mkdir(join(otherCwd, ".oni", "skills"), { recursive: true });
    await makeSkill(join(otherCwd, ".oni", "skills"), "b", "name: b\ndescription: b");

    const emittedLocal: Array<{ type: string; [k: string]: unknown }> = [];
    const registry = createSkillRegistry({
      configRoot,
      cwd,
      emit: (event, payload) => emittedLocal.push({ type: event, ...payload }),
    });
    await registry.reload(cwd);
    const cache = makeSystemPromptCache();

    const runtime = new AgentRuntime({
      compiled: { stream: async function* () { /* unused */ } } as unknown as Parameters<typeof AgentRuntime>[0]["compiled"],
      threadId: "t1",
      emit: (ev) => emittedLocal.push(ev as { type: string }),
      cwd,
      skillRegistry: registry,
      systemPromptCache: cache,
    });
    // warm the cache
    await cache.get(
      {
        cwd,
        configRoot,
        settings: defaultSettings(),
        skills: [],
        tools: [],
        flags: {},
        modelName: "m",
        thinkingLevel: "off",
        activeSkillsV2: registry.activeFor({ cwd, agent_role: "root" }),
      },
      buildSystemPrompt,
    );
    expect(cache.stats.builds).toBe(1);

    emittedLocal.length = 0;
    await runtime.setCwd(otherCwd);
    // new skill set reflects new cwd
    expect(registry.listAll().map((s) => s.name)).toEqual(["b"]);
    // skills_reloaded event observed
    expect(emittedLocal.some((e) => e.type === "skills_reloaded")).toBe(true);
    // system-prompt cache entry cleared → next get() triggers a rebuild
    await cache.get(
      {
        cwd: otherCwd,
        configRoot,
        settings: defaultSettings(),
        skills: [],
        tools: [],
        flags: {},
        modelName: "m",
        thinkingLevel: "off",
        activeSkillsV2: registry.activeFor({ cwd: otherCwd, agent_role: "root" }),
      },
      buildSystemPrompt,
    );
    expect(cache.stats.builds).toBe(2);
    expect(runtime.cwd).toBe(otherCwd);
  });

  it("AgentRuntime.setCwd with no registry is a no-op (safe default)", async () => {
    const { AgentRuntime } = await import("../../src/runtime.js");
    const runtime = new AgentRuntime({
      compiled: { stream: async function* () { /* */ } } as unknown as Parameters<typeof AgentRuntime>[0]["compiled"],
      threadId: "t1",
      emit: () => {},
      cwd,
    });
    await runtime.setCwd(join(root, "wherever"));
    expect(runtime.cwd).toBe(join(root, "wherever"));
  });

  // ---------------------------------------------------------------------
  // T14 — RPC commands (2 cases)
  // ---------------------------------------------------------------------

  it("list_skills RPC enumerates with active flag and respects scope", async () => {
    await makeSkill(join(cwd, ".oni", "skills"), "p-one", "name: p-one\ndescription: project");
    await makeSkill(join(configRoot, "skills"), "u-one", "name: u-one\ndescription: user");

    const registry = createSkillRegistry({ configRoot, cwd });
    await registry.reload(cwd);

    const { createRpcHandlers } = await import("../../src/modes/rpc.js");
    const handlers = createRpcHandlers();
    const ctx = {
      currentSessionId: "s",
      modelRegistry: [],
      autoCompaction: true,
      autoRetry: true,
      currentModel: null,
      currentThinking: "off" as const,
      skillRegistry: registry,
      runtimeCwd: cwd,
      agentRole: "root" as const,
    } as unknown as Parameters<ReturnType<typeof createRpcHandlers>[string]>[1];
    const all = (await handlers.list_skills?.({ include_inactive: true }, ctx)) as {
      skills: Array<{ name: string; source: string; active: boolean }>;
    };
    const allNames = all.skills.map((s) => s.name).sort();
    expect(allNames).toEqual(["p-one", "u-one"]);

    const projectOnly = (await handlers.list_skills?.(
      { scope: "project", include_inactive: true },
      ctx,
    )) as { skills: Array<{ name: string; source: string }> };
    const projNames = projectOnly.skills.map((s) => s.name);
    expect(projNames).toEqual(["p-one"]);
  });

  it("invoke_skill RPC returns substituted content with no tool dispatch", async () => {
    await makeSkill(
      join(cwd, ".oni", "skills"),
      "inv",
      "name: inv\ndescription: inv\narguments:\n  - name: x",
      "value=${x}",
    );
    const registry = createSkillRegistry({ configRoot, cwd });
    await registry.reload(cwd);

    const { createRpcHandlers } = await import("../../src/modes/rpc.js");
    const handlers = createRpcHandlers();
    const ctx = {
      currentSessionId: "s",
      modelRegistry: [],
      autoCompaction: true,
      autoRetry: true,
      currentModel: null,
      currentThinking: "off" as const,
      skillRegistry: registry,
      runtimeCwd: cwd,
      agentRole: "root" as const,
    } as unknown as Parameters<ReturnType<typeof createRpcHandlers>[string]>[1];
    const resp = (await handlers.invoke_skill?.(
      { name: "inv", args: { x: "42" } },
      ctx,
    )) as { content: string };
    expect(resp.content.trim()).toBe("value=42");
  });

  // ---------------------------------------------------------------------
  // T15 — N=2 isolation + swarmTopology round-trip (2 cases)
  // ---------------------------------------------------------------------

  it("N=2 isolation: two registries with different cwds have distinct active sets", async () => {
    const cwdB = join(root, "proj-b");
    await mkdir(join(cwdB, ".oni", "skills"), { recursive: true });
    await makeSkill(join(cwd, ".oni", "skills"), "solo-a", "name: solo-a\ndescription: a");
    await makeSkill(join(cwdB, ".oni", "skills"), "solo-b", "name: solo-b\ndescription: b");

    const regA = createSkillRegistry({ configRoot, cwd });
    const regB = createSkillRegistry({ configRoot, cwd: cwdB });
    await regA.reload(cwd);
    await regB.reload(cwdB);

    expect(regA.listAll().map((s) => s.name)).toEqual(["solo-a"]);
    expect(regB.listAll().map((s) => s.name)).toEqual(["solo-b"]);
  });

  it("swarmTopology frontmatter parses and round-trips via registry.get()", async () => {
    await makeSkill(
      join(cwd, ".oni", "skills"),
      "fanny",
      `name: fanny\ndescription: swarm\nswarmTopology:\n  topology: fan_out\n  tasks: 4`,
    );
    const registry = createSkillRegistry({ configRoot, cwd });
    await registry.reload(cwd);
    const skill = registry.get("fanny");
    expect(skill?.frontmatter.swarmTopology?.topology).toBe("fan_out");
    expect(skill?.frontmatter.swarmTopology?.tasks).toBe(4);
  });
});
