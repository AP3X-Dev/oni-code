import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { promises as fs } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildSystemPrompt } from "../src/system-prompt.js";
import { DEFAULT_SYSTEM_PROMPT, defaultSettings } from "../src/defaults.js";
import type { Skill, ToolSchema } from "../src/types.js";

async function makeTree(): Promise<{ root: string; cwd: string; configRoot: string; clean: () => Promise<void> }> {
  const root = await mkdtemp(join(tmpdir(), "oni-sysprompt-"));
  const cwd = join(root, "project");
  const configRoot = join(root, "configRoot");
  await fs.mkdir(cwd, { recursive: true });
  await fs.mkdir(configRoot, { recursive: true });
  return { root, cwd, configRoot, clean: () => rm(root, { recursive: true, force: true }) };
}

function baseInput(cwd: string, configRoot: string, overrides: Partial<Parameters<typeof buildSystemPrompt>[0]> = {}): Parameters<typeof buildSystemPrompt>[0] {
  return {
    cwd,
    configRoot,
    settings: defaultSettings(),
    skills: [],
    tools: [],
    flags: {},
    modelName: "anthropic/claude-sonnet",
    thinkingLevel: "medium",
    now: new Date("2026-04-11T12:00:00Z"),
    ...overrides,
  };
}

describe("buildSystemPrompt — precedence chain", () => {
  let tree: Awaited<ReturnType<typeof makeTree>>;
  beforeEach(async () => { tree = await makeTree(); });
  afterEach(async () => { await tree.clean(); });

  it("step 1: defaults when nothing else is set", async () => {
    const out = await buildSystemPrompt(baseInput(tree.cwd, tree.configRoot));
    expect(out).toContain(DEFAULT_SYSTEM_PROMPT.trim());
    expect(out).toContain("<environment>");
  });

  it("settings.system_prompt.override replaces default (below --system-prompt in precedence)", async () => {
    const out = await buildSystemPrompt(
      baseInput(tree.cwd, tree.configRoot, {
        settings: { ...defaultSettings(), system_prompt: { override: "SETTINGS_OVERRIDE_BASE" } },
      }),
    );
    expect(out).toContain("SETTINGS_OVERRIDE_BASE");
    expect(out).not.toContain(DEFAULT_SYSTEM_PROMPT.trim().slice(0, 20));
  });

  it("--system-prompt flag beats settings.system_prompt.override", async () => {
    const out = await buildSystemPrompt(
      baseInput(tree.cwd, tree.configRoot, {
        flags: { systemPrompt: "FLAG_BASE_WINS" },
        settings: { ...defaultSettings(), system_prompt: { override: "SETTINGS_LOSES" } },
      }),
    );
    expect(out).toContain("FLAG_BASE_WINS");
    expect(out).not.toContain("SETTINGS_LOSES");
  });

  it("settings.system_prompt.append is appended after file-based APPEND_SYSTEM chain", async () => {
    await fs.writeFile(join(tree.configRoot, "APPEND_SYSTEM.md"), "GLOBAL_APPEND_TEXT\n", "utf8");
    const out = await buildSystemPrompt(
      baseInput(tree.cwd, tree.configRoot, {
        settings: { ...defaultSettings(), system_prompt: { append: "SETTINGS_APPEND_TEXT" } },
      }),
    );
    expect(out).toContain("GLOBAL_APPEND_TEXT");
    expect(out).toContain("SETTINGS_APPEND_TEXT");
    expect(out.indexOf("GLOBAL_APPEND_TEXT")).toBeLessThan(out.indexOf("SETTINGS_APPEND_TEXT"));
  });

  it("step 2: --system-prompt replaces default", async () => {
    const out = await buildSystemPrompt(
      baseInput(tree.cwd, tree.configRoot, { flags: { systemPrompt: "custom base prompt text" } }),
    );
    expect(out).toContain("custom base prompt text");
    expect(out).not.toContain(DEFAULT_SYSTEM_PROMPT.trim().slice(0, 20));
  });

  it("step 3: global SYSTEM.md replaces default when no flag", async () => {
    await fs.writeFile(join(tree.configRoot, "SYSTEM.md"), "global base prompt");
    const out = await buildSystemPrompt(baseInput(tree.cwd, tree.configRoot));
    expect(out).toContain("global base prompt");
    expect(out).not.toContain(DEFAULT_SYSTEM_PROMPT.trim().slice(0, 20));
  });

  it("step 4: project .oni/SYSTEM.md replaces default when no flag and no global", async () => {
    await fs.mkdir(join(tree.cwd, ".oni"), { recursive: true });
    await fs.writeFile(join(tree.cwd, ".oni", "SYSTEM.md"), "project base prompt");
    const out = await buildSystemPrompt(baseInput(tree.cwd, tree.configRoot));
    expect(out).toContain("project base prompt");
    expect(out).not.toContain(DEFAULT_SYSTEM_PROMPT.trim().slice(0, 20));
  });

  it("precedence: flag > global > project", async () => {
    await fs.writeFile(join(tree.configRoot, "SYSTEM.md"), "global base");
    await fs.mkdir(join(tree.cwd, ".oni"), { recursive: true });
    await fs.writeFile(join(tree.cwd, ".oni", "SYSTEM.md"), "project base");

    // With flag: flag wins.
    const flag = await buildSystemPrompt(
      baseInput(tree.cwd, tree.configRoot, { flags: { systemPrompt: "flag base" } }),
    );
    expect(flag).toContain("flag base");
    expect(flag).not.toContain("global base");
    expect(flag).not.toContain("project base");

    // Without flag: global wins over project.
    const noFlag = await buildSystemPrompt(baseInput(tree.cwd, tree.configRoot));
    expect(noFlag).toContain("global base");
    expect(noFlag).not.toContain("project base");
  });

  it("step 5: global APPEND_SYSTEM.md is appended", async () => {
    await fs.writeFile(join(tree.configRoot, "APPEND_SYSTEM.md"), "global-appendage");
    const out = await buildSystemPrompt(baseInput(tree.cwd, tree.configRoot));
    expect(out).toContain("global-appendage");
    expect(out.indexOf("global-appendage")).toBeGreaterThan(out.indexOf(DEFAULT_SYSTEM_PROMPT.trim().slice(0, 15)));
  });

  it("step 6: project APPEND_SYSTEM.md is appended after global append", async () => {
    await fs.writeFile(join(tree.configRoot, "APPEND_SYSTEM.md"), "global-appendage");
    await fs.mkdir(join(tree.cwd, ".oni"), { recursive: true });
    await fs.writeFile(join(tree.cwd, ".oni", "APPEND_SYSTEM.md"), "project-appendage");
    const out = await buildSystemPrompt(baseInput(tree.cwd, tree.configRoot));
    expect(out.indexOf("project-appendage")).toBeGreaterThan(out.indexOf("global-appendage"));
  });

  it("step 7: --append-system-prompt as literal text", async () => {
    const out = await buildSystemPrompt(
      baseInput(tree.cwd, tree.configRoot, { flags: { appendSystemPrompt: "literal extra" } }),
    );
    expect(out).toContain("literal extra");
  });

  it("step 7: --append-system-prompt as a file path reads the file", async () => {
    const path = join(tree.cwd, "extra.md");
    await fs.writeFile(path, "from-file-appendage");
    const out = await buildSystemPrompt(
      baseInput(tree.cwd, tree.configRoot, { flags: { appendSystemPrompt: path } }),
    );
    expect(out).toContain("from-file-appendage");
  });

  it("step 8: AGENTS.md / CLAUDE.md walked from cwd to root", async () => {
    // Create nested: {root}/project/sub/sub2/cwd-here
    const deep = join(tree.cwd, "sub", "sub2", "cwd-here");
    await fs.mkdir(deep, { recursive: true });
    await fs.writeFile(join(tree.cwd, "AGENTS.md"), "agents-at-project-root");
    await fs.writeFile(join(tree.cwd, "sub", "CLAUDE.md"), "claude-at-sub");
    await fs.writeFile(join(deep, "AGENTS.md"), "agents-at-deep-cwd");
    const out = await buildSystemPrompt(baseInput(deep, tree.configRoot));
    // Root-first ordering: agents-at-project-root should appear before agents-at-deep-cwd.
    const a = out.indexOf("agents-at-project-root");
    const b = out.indexOf("claude-at-sub");
    const c = out.indexOf("agents-at-deep-cwd");
    expect(a).toBeGreaterThanOrEqual(0);
    expect(b).toBeGreaterThanOrEqual(0);
    expect(c).toBeGreaterThanOrEqual(0);
    expect(a).toBeLessThan(b);
    expect(b).toBeLessThan(c);
  });

  it("step 9: skills block is appended, disable-model-invocation omitted", async () => {
    const skills: Skill[] = [
      { name: "s-one", description: "first skill", path: "/p1", source: "project", disableModelInvocation: false, body: "" },
      { name: "s-two", description: "hidden skill", path: "/p2", source: "project", disableModelInvocation: true, body: "" },
    ];
    const out = await buildSystemPrompt(baseInput(tree.cwd, tree.configRoot, { skills }));
    expect(out).toContain("<available_skills>");
    expect(out).toContain("s-one");
    expect(out).not.toContain("s-two");
  });

  it("step 10: tool-use guidelines are appended", async () => {
    const tools: ToolSchema[] = [
      { name: "read_file", description: "reads a file", parameters: { type: "object", properties: {} } },
      { name: "bash", description: "runs a shell command", parameters: { type: "object", properties: {} } },
    ];
    const out = await buildSystemPrompt(baseInput(tree.cwd, tree.configRoot, { tools }));
    expect(out).toContain("<available_tools>");
    expect(out).toContain("read_file");
    expect(out).toContain("bash");
  });

  it("step 11: footer carries cwd, iso date, model, thinking level", async () => {
    const out = await buildSystemPrompt(baseInput(tree.cwd, tree.configRoot));
    expect(out).toContain("<environment>");
    expect(out).toContain(`<cwd>${tree.cwd}</cwd>`);
    expect(out).toContain("<date>2026-04-11</date>");
    expect(out).toContain("<model>anthropic/claude-sonnet</model>");
    expect(out).toContain("<thinking_level>medium</thinking_level>");
  });

  it("full chain snapshot — ordering stable", async () => {
    await fs.writeFile(join(tree.configRoot, "APPEND_SYSTEM.md"), "global-append");
    await fs.mkdir(join(tree.cwd, ".oni"), { recursive: true });
    await fs.writeFile(join(tree.cwd, ".oni", "APPEND_SYSTEM.md"), "project-append");
    await fs.writeFile(join(tree.cwd, "CLAUDE.md"), "claude-md-content");
    const out = await buildSystemPrompt(
      baseInput(tree.cwd, tree.configRoot, {
        flags: { appendSystemPrompt: "flag-append" },
        skills: [{ name: "a", description: "b", path: "/q", source: "project", disableModelInvocation: false, body: "" }],
        tools: [{ name: "t", description: "d", parameters: { type: "object", properties: {} } }],
      }),
    );
    // Check ordering: base default -> global-append -> project-append -> flag-append -> claude-md -> skills -> tools -> environment
    const positions = [
      out.indexOf(DEFAULT_SYSTEM_PROMPT.trim().slice(0, 20)),
      out.indexOf("global-append"),
      out.indexOf("project-append"),
      out.indexOf("flag-append"),
      out.indexOf("claude-md-content"),
      out.indexOf("<available_skills>"),
      out.indexOf("<available_tools>"),
      out.indexOf("<environment>"),
    ];
    for (let i = 1; i < positions.length; i++) {
      expect(positions[i]).toBeGreaterThan(positions[i - 1]!);
    }
  });

  it("no {{var}} substitution occurs (design decision D-no-templating)", async () => {
    const out = await buildSystemPrompt(
      baseInput(tree.cwd, tree.configRoot, {
        flags: { systemPrompt: "literal {{cwd}} {{model}} unchanged" },
      }),
    );
    expect(out).toContain("{{cwd}}");
    expect(out).toContain("{{model}}");
  });
});
