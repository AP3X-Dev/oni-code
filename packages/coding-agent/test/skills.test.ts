import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { promises as fs } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadSkills, toPromptBlock } from "../src/skills.js";

async function makeTree(): Promise<{ root: string; clean: () => Promise<void> }> {
  const root = await mkdtemp(join(tmpdir(), "oni-skills-"));
  return { root, clean: () => rm(root, { recursive: true, force: true }) };
}

async function writeSkill(dir: string, name: string, fm: Record<string, unknown>, body = "body text"): Promise<string> {
  const path = join(dir, `${name}.md`);
  const front =
    "---\n" +
    Object.entries(fm)
      .map(([k, v]) => `${k}: ${typeof v === "string" ? JSON.stringify(v) : v}`)
      .join("\n") +
    "\n---\n" +
    body +
    "\n";
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path, front, "utf8");
  return path;
}

async function writeDirSkill(
  parent: string,
  dirName: string,
  fm: Record<string, unknown>,
  body = "body text",
): Promise<string> {
  const skillDir = join(parent, dirName);
  await fs.mkdir(skillDir, { recursive: true });
  const path = join(skillDir, "SKILL.md");
  const front =
    "---\n" +
    Object.entries(fm)
      .map(([k, v]) => `${k}: ${typeof v === "string" ? JSON.stringify(v) : v}`)
      .join("\n") +
    "\n---\n" +
    body +
    "\n";
  await fs.writeFile(path, front, "utf8");
  return path;
}

describe("loadSkills — frontmatter parsing", () => {
  let tree: Awaited<ReturnType<typeof makeTree>>;
  beforeEach(async () => { tree = await makeTree(); });
  afterEach(async () => { await tree.clean(); });

  it("reads a valid flat .md skill", async () => {
    await writeSkill(tree.root, "my-skill", { name: "my-skill", description: "does X" });
    const { skills, warnings } = await loadSkills([{ dir: tree.root, source: "project" }]);
    expect(warnings).toEqual([]);
    expect(skills).toHaveLength(1);
    expect(skills[0]).toMatchObject({
      name: "my-skill",
      description: "does X",
      source: "project",
      disableModelInvocation: false,
    });
    expect(skills[0]?.body).toContain("body text");
  });

  it("reads SKILL.md inside a subdirectory", async () => {
    await writeDirSkill(tree.root, "dir-skill", { name: "dir-skill", description: "subdir skill" });
    const { skills, warnings } = await loadSkills([{ dir: tree.root, source: "project" }]);
    expect(warnings).toEqual([]);
    expect(skills).toHaveLength(1);
    expect(skills[0]?.name).toBe("dir-skill");
  });

  it("warns when name is missing", async () => {
    await writeSkill(tree.root, "bad", { description: "no name" });
    const { skills, warnings } = await loadSkills([{ dir: tree.root, source: "project" }]);
    expect(skills).toHaveLength(0);
    expect(warnings.length).toBe(1);
    expect(warnings[0]).toMatch(/name/);
  });

  it("warns when name is not lowercase-hyphen", async () => {
    await writeSkill(tree.root, "BadName", { name: "BadName", description: "x" });
    const { skills, warnings } = await loadSkills([{ dir: tree.root, source: "project" }]);
    expect(skills).toHaveLength(0);
    expect(warnings[0]).toMatch(/lowercase-hyphen/);
  });

  it("warns when name doesn't match file/dir", async () => {
    await writeSkill(tree.root, "filename", { name: "different-name", description: "x" });
    const { skills, warnings } = await loadSkills([{ dir: tree.root, source: "project" }]);
    expect(skills).toHaveLength(0);
    expect(warnings[0]).toMatch(/match/);
  });

  it("warns when description is missing or too long", async () => {
    await writeSkill(tree.root, "no-desc", { name: "no-desc" });
    const long = "a".repeat(1100);
    await writeSkill(tree.root, "long-desc", { name: "long-desc", description: long });
    const { warnings } = await loadSkills([{ dir: tree.root, source: "project" }]);
    expect(warnings.some((w) => /description/i.test(w) && /required/i.test(w))).toBe(true);
    expect(warnings.some((w) => /exceeds/.test(w))).toBe(true);
  });

  it("respects disable-model-invocation", async () => {
    await writeSkill(tree.root, "hidden", {
      name: "hidden",
      description: "stealth",
      "disable-model-invocation": true,
    });
    const { skills } = await loadSkills([{ dir: tree.root, source: "project" }]);
    expect(skills[0]?.disableModelInvocation).toBe(true);
  });
});

describe("loadSkills — discovery order + dedupe", () => {
  let tree: Awaited<ReturnType<typeof makeTree>>;
  beforeEach(async () => { tree = await makeTree(); });
  afterEach(async () => { await tree.clean(); });

  it("first-wins dedupe across sources: project beats global", async () => {
    const projectDir = join(tree.root, "project");
    const globalDir = join(tree.root, "global");
    await writeSkill(projectDir, "shared", { name: "shared", description: "project wins" });
    await writeSkill(globalDir, "shared", { name: "shared", description: "global loses" });
    const { skills } = await loadSkills([
      { dir: projectDir, source: "project" },
      { dir: globalDir, source: "global" },
    ]);
    expect(skills).toHaveLength(1);
    expect(skills[0]?.description).toBe("project wins");
    expect(skills[0]?.source).toBe("project");
  });

  it("includes skills from both when names differ", async () => {
    const projectDir = join(tree.root, "project");
    const globalDir = join(tree.root, "global");
    await writeSkill(projectDir, "p-only", { name: "p-only", description: "p" });
    await writeSkill(globalDir, "g-only", { name: "g-only", description: "g" });
    const { skills } = await loadSkills([
      { dir: projectDir, source: "project" },
      { dir: globalDir, source: "global" },
    ]);
    expect(new Set(skills.map((s) => s.name))).toEqual(new Set(["p-only", "g-only"]));
  });

  it("missing source dirs are tolerated", async () => {
    const { skills, warnings } = await loadSkills([
      { dir: join(tree.root, "nope"), source: "project" },
    ]);
    expect(skills).toEqual([]);
    expect(warnings).toEqual([]);
  });
});

describe("toPromptBlock", () => {
  it("renders the documented XML shape", () => {
    const out = toPromptBlock([
      {
        name: "one",
        description: "the one",
        path: "/tmp/one.md",
        source: "project",
        disableModelInvocation: false,
        body: "",
      },
      {
        name: "two",
        description: "the <two> & special",
        path: "/tmp/two.md",
        source: "global",
        disableModelInvocation: false,
        body: "",
      },
    ]);
    expect(out).toContain("<available_skills>");
    expect(out).toContain("</available_skills>");
    expect(out).toContain("<name>one</name>");
    expect(out).toContain("<description>the one</description>");
    expect(out).toContain("<location>/tmp/one.md</location>");
    expect(out).toContain("the &lt;two&gt; &amp; special");
  });

  it("omits skills with disableModelInvocation", () => {
    const out = toPromptBlock([
      {
        name: "shown",
        description: "yes",
        path: "/x",
        source: "project",
        disableModelInvocation: false,
        body: "",
      },
      {
        name: "hidden",
        description: "no",
        path: "/y",
        source: "project",
        disableModelInvocation: true,
        body: "",
      },
    ]);
    expect(out).toContain("shown");
    expect(out).not.toContain("hidden");
  });

  it("returns empty string when all skills are hidden or list is empty", () => {
    expect(toPromptBlock([])).toBe("");
    expect(
      toPromptBlock([
        {
          name: "x",
          description: "y",
          path: "/p",
          source: "project",
          disableModelInvocation: true,
          body: "",
        },
      ]),
    ).toBe("");
  });
});
