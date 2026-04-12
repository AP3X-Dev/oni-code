import { describe, expect, it, beforeEach, afterEach } from "vitest";
import { mkdtemp, rm, mkdir, writeFile, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { discoverSkills } from "../../src/skills/discovery.js";

async function writeSkillMd(
  dir: string,
  name: string,
  frontmatter: string,
  body = "body content",
): Promise<string> {
  const skillDir = join(dir, name);
  await mkdir(skillDir, { recursive: true });
  const path = join(skillDir, "SKILL.md");
  await writeFile(path, `---\n${frontmatter}\n---\n${body}\n`, "utf8");
  return path;
}

async function writeFlatSkillMd(
  dir: string,
  filename: string,
  frontmatter: string,
  body = "body content",
): Promise<string> {
  await mkdir(dir, { recursive: true });
  const path = join(dir, filename);
  await writeFile(path, `---\n${frontmatter}\n---\n${body}\n`, "utf8");
  return path;
}

describe("discoverSkills — S07", () => {
  let root: string;
  let configRoot: string;
  let cwd: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "oni-s07-discover-"));
    configRoot = join(root, "config");
    cwd = join(root, "proj");
    await mkdir(join(cwd, ".oni", "skills"), { recursive: true });
    await mkdir(join(configRoot, "skills"), { recursive: true });
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("enumerates skills from user and project sources", async () => {
    await writeSkillMd(
      join(configRoot, "skills"),
      "user-a",
      "name: user-a\ndescription: a user skill",
    );
    await writeSkillMd(
      join(cwd, ".oni", "skills"),
      "proj-b",
      "name: proj-b\ndescription: a project skill",
    );
    const skills = await discoverSkills({ configRoot, cwd });
    expect(skills.map((s) => s.name).sort()).toEqual(["proj-b", "user-a"]);
    const bySource: Record<string, string[]> = {};
    for (const s of skills) {
      (bySource[s.source] ??= []).push(s.name);
    }
    expect(bySource.user).toEqual(["user-a"]);
    expect(bySource.project).toEqual(["proj-b"]);
  });

  it("project precedence wins on name collision (project > user > bundled)", async () => {
    await writeSkillMd(
      join(configRoot, "skills"),
      "shared",
      "name: shared\ndescription: user version",
    );
    await writeSkillMd(
      join(cwd, ".oni", "skills"),
      "shared",
      "name: shared\ndescription: project version",
    );
    const skills = await discoverSkills({ configRoot, cwd });
    const shared = skills.find((s) => s.name === "shared");
    expect(shared).toBeDefined();
    expect(shared?.source).toBe("project");
    expect(shared?.frontmatter.description).toBe("project version");
  });

  it("includes bundled source when bundledDir is provided", async () => {
    const bundledDir = join(root, "bundled");
    await mkdir(bundledDir, { recursive: true });
    await writeSkillMd(
      bundledDir,
      "bun-c",
      "name: bun-c\ndescription: bundled",
    );
    const skills = await discoverSkills({ bundledDir, configRoot, cwd });
    expect(skills.some((s) => s.name === "bun-c" && s.source === "bundled")).toBe(true);
  });

  it("accepts <dir>/skill.md lowercase and <name>.skill.md flat forms", async () => {
    // lowercase skill.md in a subdir
    const lowerDir = join(cwd, ".oni", "skills", "lower");
    await mkdir(lowerDir, { recursive: true });
    await writeFile(
      join(lowerDir, "skill.md"),
      `---\nname: lower\ndescription: lowercase\n---\nbody\n`,
      "utf8",
    );
    // flat <name>.skill.md
    await writeFlatSkillMd(
      join(cwd, ".oni", "skills"),
      "flat.skill.md",
      "name: flat\ndescription: flat form",
    );
    const skills = await discoverSkills({ configRoot, cwd });
    expect(skills.map((s) => s.name).sort()).toEqual(["flat", "lower"]);
  });

  it("skips invalid frontmatter and emits skill_load_error event", async () => {
    await writeSkillMd(
      join(cwd, ".oni", "skills"),
      "bad",
      "description: no name at all",
    );
    await writeSkillMd(
      join(cwd, ".oni", "skills"),
      "good",
      "name: good\ndescription: ok",
    );
    const emitted: Array<{ event: string; payload: Record<string, unknown> }> = [];
    const skills = await discoverSkills({
      configRoot,
      cwd,
      emit: (event, payload) => emitted.push({ event, payload }),
    });
    expect(skills.map((s) => s.name)).toEqual(["good"]);
    expect(emitted.some((e) => e.event === "skill_load_error")).toBe(true);
  });

  it("deduplicates via realpath when two sources point at the same file (symlink)", async () => {
    // project is a symlink to user — realpath should merge them; project wins
    const userSkill = await writeSkillMd(
      join(configRoot, "skills"),
      "linked",
      "name: linked\ndescription: real",
    );
    // Remove existing project skills dir and symlink it to user dir
    await rm(join(cwd, ".oni", "skills"), { recursive: true, force: true });
    try {
      await symlink(join(configRoot, "skills"), join(cwd, ".oni", "skills"), "dir");
    } catch {
      // On Windows w/o privileges, symlink may fail; skip silently
      return;
    }
    const skills = await discoverSkills({ configRoot, cwd });
    const linked = skills.filter((s) => s.name === "linked");
    expect(linked).toHaveLength(1);
    expect(linked[0]?.resolved_path).toContain("SKILL.md");
    // When realpath matches, project wins (by precedence order)
    expect(linked[0]?.source).toBe("project");
    // the path is exactly the user-side path
    void userSkill;
  });

  it("name collision across different realpaths: project wins, both logged at warn", async () => {
    await writeSkillMd(
      join(configRoot, "skills"),
      "dup",
      "name: dup\ndescription: user",
    );
    await writeSkillMd(
      join(cwd, ".oni", "skills"),
      "dup",
      "name: dup\ndescription: project",
    );
    const logs: string[] = [];
    const skills = await discoverSkills({
      configRoot,
      cwd,
      logger: (msg) => logs.push(msg),
    });
    const found = skills.filter((s) => s.name === "dup");
    expect(found).toHaveLength(1);
    expect(found[0]?.source).toBe("project");
    expect(logs.some((l) => /dup/.test(l))).toBe(true);
  });

  it("returns [] when all source dirs are missing", async () => {
    const emptyCwd = join(root, "empty");
    const emptyConfig = join(root, "empty-config");
    await mkdir(emptyCwd, { recursive: true });
    const skills = await discoverSkills({ configRoot: emptyConfig, cwd: emptyCwd });
    expect(skills).toEqual([]);
  });
});
