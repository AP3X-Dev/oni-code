import { describe, expect, it, beforeEach, afterEach } from "vitest";
import { mkdtemp, rm, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSkillRegistry } from "../../src/skills/registry.js";
import { mergeHooksWithSkills } from "../../src/skills/hooks-merge.js";
import { defaultSettings } from "../../src/defaults.js";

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

describe("createSkillRegistry — S07", () => {
  let root: string;
  let configRoot: string;
  let cwd: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "oni-s07-reg-"));
    configRoot = join(root, "config");
    cwd = join(root, "proj");
    await mkdir(join(cwd, ".oni", "skills"), { recursive: true });
    await mkdir(join(configRoot, "skills"), { recursive: true });
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("reload replaces the active skill set", async () => {
    await makeSkill(
      join(cwd, ".oni", "skills"),
      "one",
      "name: one\ndescription: first",
    );
    const registry = createSkillRegistry({ configRoot, cwd });
    await registry.reload(cwd);
    expect(registry.listAll().map((s) => s.name)).toEqual(["one"]);

    await makeSkill(
      join(cwd, ".oni", "skills"),
      "two",
      "name: two\ndescription: second",
    );
    await registry.reload(cwd);
    expect(registry.listAll().map((s) => s.name).sort()).toEqual(["one", "two"]);
  });

  it("get(name) returns the skill or undefined", async () => {
    await makeSkill(
      join(cwd, ".oni", "skills"),
      "alpha",
      "name: alpha\ndescription: a",
    );
    const registry = createSkillRegistry({ configRoot, cwd });
    await registry.reload(cwd);
    expect(registry.get("alpha")?.name).toBe("alpha");
    expect(registry.get("missing")).toBeUndefined();
  });

  it("activeFor — paths filter (glob vs cwd)", async () => {
    await makeSkill(
      join(cwd, ".oni", "skills"),
      "ts-only",
      `name: ts-only\ndescription: TS projects\npaths:\n  - "**/ts-proj*"`,
    );
    await makeSkill(
      join(cwd, ".oni", "skills"),
      "always",
      "name: always\ndescription: no paths — always active",
    );
    const registry = createSkillRegistry({ configRoot, cwd });
    await registry.reload(cwd);

    const activeInTs = registry
      .activeFor({ cwd: "/home/u/ts-proj", agent_role: "root" })
      .map((s) => s.name)
      .sort();
    expect(activeInTs).toEqual(["always", "ts-only"]);

    const activeInPy = registry
      .activeFor({ cwd: "/home/u/py-proj", agent_role: "root" })
      .map((s) => s.name);
    expect(activeInPy).toEqual(["always"]);
  });

  it("activeFor — allowedRoles filter", async () => {
    await makeSkill(
      join(cwd, ".oni", "skills"),
      "root-only",
      `name: root-only\ndescription: privileged\nallowedRoles:\n  - root`,
    );
    await makeSkill(
      join(cwd, ".oni", "skills"),
      "anyone",
      "name: anyone\ndescription: no roles",
    );
    const registry = createSkillRegistry({ configRoot, cwd });
    await registry.reload(cwd);

    const asRoot = registry.activeFor({ cwd, agent_role: "root" }).map((s) => s.name).sort();
    expect(asRoot).toEqual(["anyone", "root-only"]);

    const asSub = registry
      .activeFor({ cwd, agent_role: "subagent" })
      .map((s) => s.name);
    expect(asSub).toEqual(["anyone"]);
  });

  it("activeHooksSpec merges hooks from active skills (per-event concat)", async () => {
    await makeSkill(
      join(cwd, ".oni", "skills"),
      "hook-a",
      `name: hook-a\ndescription: a\nhooks:\n  PreToolUse:\n    - command: echo a`,
    );
    await makeSkill(
      join(cwd, ".oni", "skills"),
      "hook-b",
      `name: hook-b\ndescription: b\nhooks:\n  PreToolUse:\n    - command: echo b\n  PostToolUse:\n    - command: echo post`,
    );
    const registry = createSkillRegistry({ configRoot, cwd });
    await registry.reload(cwd);

    const spec = registry.activeHooksSpec({ cwd, agent_role: "root" });
    expect(spec.PreToolUse?.length).toBe(2);
    const preCommands = (spec.PreToolUse ?? []).map((h) => h.command).sort();
    expect(preCommands).toEqual(["echo a", "echo b"]);
    expect(spec.PostToolUse?.[0]?.command).toBe("echo post");
  });

  it("mergeHooksWithSkills concats user-configured events + active-skill hooks", async () => {
    await makeSkill(
      join(cwd, ".oni", "skills"),
      "sh",
      `name: sh\ndescription: s\nhooks:\n  PreToolUse:\n    - command: from-skill`,
    );
    const registry = createSkillRegistry({ configRoot, cwd });
    await registry.reload(cwd);

    const base = defaultSettings();
    base.hooks.events.PreToolUse = [{ command: "from-user" }];

    const merged = mergeHooksWithSkills(base, registry, { cwd, agent_role: "root" });
    const commands = (merged.hooks.events.PreToolUse ?? []).map((h) => h.command);
    expect(commands).toEqual(["from-user", "from-skill"]);
    // Source settings is not mutated
    expect(base.hooks.events.PreToolUse?.length).toBe(1);
  });
});
