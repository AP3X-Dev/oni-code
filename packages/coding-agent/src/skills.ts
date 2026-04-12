/**
 * Legacy skills loader (v1). Retained for:
 *   - `defaultSkillDirs`/`loadSkills` callers (sdk.ts, main.ts tests)
 *   - `toPromptBlock()` consumed by system-prompt.ts
 *   - existing `test/skills.test.ts` coverage of v1 semantics
 *
 * S07 introduces a parallel Skills v2 system in `./skills/` with
 * frontmatter-driven activation, argument substitution, Skill tool
 * dispatch, and hook merging. New runtime uses v2 via `createSkillRegistry`;
 * v1 remains for pre-S07 embedders.
 *
 * New code should import from `./skills/index.js`.
 */

import { promises as fs } from "node:fs";
import { basename, join } from "node:path";
import matter from "gray-matter";
import type { Skill } from "./types.js";
import { getConfig } from "./config.js";

// Re-export S07 Skills v2 barrel so callers using the legacy module path
// can reach v2 APIs without a separate import.
export * from "./skills/index.js";

export type SkillSource = "project" | "global" | "package";

export type SkillDir = { dir: string; source: SkillSource };

export type LoadedSkills = {
  skills: Skill[];
  warnings: string[];
};

const NAME_PATTERN = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
const NAME_MAX_LEN = 64;
const DESCRIPTION_MAX_LEN = 1024;

type Frontmatter = {
  name?: unknown;
  description?: unknown;
  "disable-model-invocation"?: unknown;
};

/**
 * Validate a parsed frontmatter block. Returns a Skill on success, or a
 * warning message on failure.
 */
function buildSkill(
  parsedName: string,
  fm: Frontmatter,
  body: string,
  path: string,
  expectedName: string,
  source: SkillSource,
): { skill?: Skill; warning?: string } {
  const rawName = typeof fm.name === "string" ? fm.name.trim() : "";
  const description = typeof fm.description === "string" ? fm.description.trim() : "";
  const disable = fm["disable-model-invocation"] === true;

  if (!rawName) {
    return { warning: `${path}: frontmatter "name" is required` };
  }
  if (!NAME_PATTERN.test(rawName)) {
    return {
      warning: `${path}: skill name "${rawName}" must be lowercase-hyphen (a-z0-9 segments separated by '-')`,
    };
  }
  if (rawName.length > NAME_MAX_LEN) {
    return { warning: `${path}: skill name exceeds ${NAME_MAX_LEN} chars` };
  }
  if (rawName !== expectedName) {
    return {
      warning: `${path}: skill name "${rawName}" must match parent-dir/file name "${expectedName}"`,
    };
  }
  if (!description) {
    return { warning: `${path}: frontmatter "description" is required` };
  }
  if (description.length > DESCRIPTION_MAX_LEN) {
    return { warning: `${path}: description exceeds ${DESCRIPTION_MAX_LEN} chars` };
  }

  void parsedName; // kept for symmetry — callers may extend in future

  return {
    skill: {
      name: rawName,
      description,
      path,
      source,
      disableModelInvocation: disable,
      body,
    },
  };
}

async function readOne(path: string, expectedName: string, source: SkillSource): Promise<{
  skill?: Skill;
  warning?: string;
}> {
  let raw: string;
  try {
    raw = await fs.readFile(path, "utf8");
  } catch (e) {
    return { warning: `${path}: cannot read — ${(e as Error).message}` };
  }
  let parsed: matter.GrayMatterFile<string>;
  try {
    parsed = matter(raw);
  } catch (e) {
    return { warning: `${path}: malformed frontmatter — ${(e as Error).message}` };
  }
  return buildSkill(expectedName, parsed.data as Frontmatter, parsed.content, path, expectedName, source);
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await fs.access(path);
    return true;
  } catch {
    return false;
  }
}

/**
 * Enumerate skills in one directory. A skill is EITHER a plain `.md` file in
 * the directory (its filename sans `.md` is the expected name) OR a
 * subdirectory containing a `SKILL.md` (the subdirectory name is the
 * expected name).
 */
async function enumerateDir(dir: string, _source: SkillSource): Promise<Array<{ path: string; name: string }>> {
  const out: Array<{ path: string; name: string }> = [];
  let entries;
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return out;
  }

  for (const entry of entries) {
    if (entry.isDirectory()) {
      const candidate = join(dir, entry.name, "SKILL.md");
      if (await pathExists(candidate)) {
        out.push({ path: candidate, name: entry.name });
      }
      continue;
    }
    if (entry.isFile() && entry.name.endsWith(".md") && entry.name !== "SKILL.md") {
      out.push({ path: join(dir, entry.name), name: basename(entry.name, ".md") });
    }
  }
  return out;
}

/**
 * Load skills from an ordered list of `{ dir, source }` entries. First-wins
 * dedupe by name (earlier entries beat later). Invalid-frontmatter files are
 * skipped with a warning.
 */
export async function loadSkills(dirs: readonly SkillDir[]): Promise<LoadedSkills> {
  const warnings: string[] = [];
  const byName = new Map<string, Skill>();

  for (const { dir, source } of dirs) {
    const entries = await enumerateDir(dir, source);
    for (const entry of entries) {
      const { skill, warning } = await readOne(entry.path, entry.name, source);
      if (warning) {
        warnings.push(warning);
        continue;
      }
      if (!skill) continue;
      if (byName.has(skill.name)) continue; // first-wins
      byName.set(skill.name, skill);
    }
  }

  return { skills: Array.from(byName.values()), warnings };
}

/**
 * Default discovery locations for production use. Returns (in order):
 *   1. project `.oni/skills/` (from the caller-provided cwd)
 *   2. global `<configRoot>/skills/` (from the caller-provided configRoot, or
 *      the global `ONIConfig.configRoot` when the caller doesn't supply one)
 *
 * The explicit configRoot parameter matters for embedders: the CLI and SDK
 * each resolve their own configRoot at startup, and global skill discovery
 * must use that same root, not whatever `getConfig()` returns.
 *
 * @oni.bot package-contributed skills are discovered by G19+ once the
 * extension / package loader is live; for now the returned list omits them.
 */
export function defaultSkillDirs(cwd: string, configRoot?: string): SkillDir[] {
  const root = configRoot ?? getConfig().configRoot;
  return [
    { dir: join(cwd, ".oni", "skills"), source: "project" },
    { dir: join(root, "skills"), source: "global" },
  ];
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

/**
 * Render skills as an `<available_skills>` XML block for system-prompt
 * inclusion. Skills with `disable-model-invocation: true` are omitted.
 */
export function toPromptBlock(skills: readonly Skill[]): string {
  const visible = skills.filter((s) => !s.disableModelInvocation);
  if (visible.length === 0) return "";
  const lines: string[] = ["<available_skills>"];
  for (const s of visible) {
    lines.push("  <skill>");
    lines.push(`    <name>${escapeXml(s.name)}</name>`);
    lines.push(`    <description>${escapeXml(s.description)}</description>`);
    lines.push(`    <location>${escapeXml(s.path)}</location>`);
    lines.push("  </skill>");
  }
  lines.push("</available_skills>");
  return lines.join("\n");
}
