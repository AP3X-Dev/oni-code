/**
 * S07 — skill discovery. Scans three sources (bundled < user < project) for
 * SKILL.md files, parses + validates frontmatter, and returns a deduped
 * `SkillV2[]`. Dedup semantics:
 *   - `realpath` every candidate. If two sources resolve to the same real
 *     path, keep the highest-precedence source (project > user > bundled).
 *   - If two different real paths carry the same `name`, keep the
 *     highest-precedence source; log a warning (`logger`).
 *
 * Invalid frontmatter (missing `name` / `description`, malformed YAML) is
 * skipped with a `skill_load_error` event and never appears in the output.
 */

import { promises as fs } from "node:fs";
import { basename, join } from "node:path";
import type { SkillSource, SkillV2 } from "./types.js";
import { parseSkillFile } from "./frontmatter.js";

export interface DiscoveryOpts {
  /** Absolute path to a bundled-skills dir. Omitted = no bundled source. */
  bundledDir?: string;
  /** Config root; user skills live at `<configRoot>/skills/`. */
  configRoot: string;
  /** Current working dir; project skills live at `<cwd>/.oni/skills/`. */
  cwd: string;
  logger?: (msg: string) => void;
  emit?: (event: string, payload: Record<string, unknown>) => void;
}

/**
 * Precedence for conflict resolution. Higher index wins.
 * (Project beats user, user beats bundled.)
 */
const SOURCE_PRIORITY: Record<SkillSource, number> = {
  bundled: 0,
  user: 1,
  project: 2,
};

interface Candidate {
  path: string;
  dirOfSource: string;
  source: SkillSource;
  expectedName: string;
}

/**
 * Enumerate candidate SKILL.md files in one source root. Accepted shapes:
 *   - `<root>/<dir>/SKILL.md`
 *   - `<root>/<dir>/skill.md` (lowercase, when no SKILL.md present)
 *   - `<root>/<name>.skill.md`
 * Depth is bounded to one level inside the root (skill dir OR flat file).
 */
async function enumerate(
  root: string,
  source: SkillSource,
): Promise<Candidate[]> {
  let entries: import("node:fs").Dirent[];
  try {
    entries = await fs.readdir(root, { withFileTypes: true });
  } catch {
    return [];
  }
  const out: Candidate[] = [];
  for (const entry of entries) {
    if (entry.isDirectory()) {
      const skillDir = join(root, entry.name);
      const upper = join(skillDir, "SKILL.md");
      try {
        await fs.access(upper);
        out.push({
          path: upper,
          dirOfSource: root,
          source,
          expectedName: entry.name,
        });
        continue;
      } catch {
        /* no SKILL.md — try skill.md */
      }
      const lower = join(skillDir, "skill.md");
      try {
        await fs.access(lower);
        out.push({
          path: lower,
          dirOfSource: root,
          source,
          expectedName: entry.name,
        });
      } catch {
        /* no skill.md either */
      }
      continue;
    }
    if (entry.isFile()) {
      // `<name>.skill.md` flat form. Also accept plain `.md` files.
      if (entry.name.endsWith(".skill.md")) {
        out.push({
          path: join(root, entry.name),
          dirOfSource: root,
          source,
          expectedName: basename(entry.name, ".skill.md"),
        });
      } else if (entry.name.endsWith(".md") && entry.name !== "SKILL.md") {
        out.push({
          path: join(root, entry.name),
          dirOfSource: root,
          source,
          expectedName: basename(entry.name, ".md"),
        });
      }
    }
  }
  return out;
}

/**
 * Main entry: scan 3 sources, parse each SKILL.md, dedupe by realpath and
 * by name, return sorted SkillV2[].
 */
export async function discoverSkills(opts: DiscoveryOpts): Promise<SkillV2[]> {
  const sources: Array<{ root: string; source: SkillSource }> = [];
  if (opts.bundledDir) sources.push({ root: opts.bundledDir, source: "bundled" });
  sources.push({ root: join(opts.configRoot, "skills"), source: "user" });
  sources.push({ root: join(opts.cwd, ".oni", "skills"), source: "project" });

  // Collect raw candidates from every source.
  const allCandidates: Candidate[] = [];
  for (const { root, source } of sources) {
    const enumerated = await enumerate(root, source);
    allCandidates.push(...enumerated);
  }

  // Parse + validate each candidate; bucket keyed by realpath so symlink
  // aliases collapse deterministically.
  const byRealpath = new Map<string, SkillV2>();

  for (const cand of allCandidates) {
    let resolved: string;
    try {
      resolved = await fs.realpath(cand.path);
    } catch {
      // If realpath fails (rare), fall back to the raw path for keying.
      resolved = cand.path;
    }

    let raw: string;
    try {
      raw = await fs.readFile(cand.path, "utf8");
    } catch (e) {
      opts.emit?.("skill_load_error", {
        path: cand.path,
        reason: `read_failed: ${(e as Error).message}`,
      });
      continue;
    }

    const parsed = parseSkillFile(raw);
    if (!parsed.frontmatter) {
      opts.emit?.("skill_load_error", {
        path: cand.path,
        reason: parsed.errors.join("; ") || "frontmatter_invalid",
      });
      continue;
    }

    const skill: SkillV2 = {
      name: parsed.frontmatter.name,
      frontmatter: parsed.frontmatter,
      body_markdown: parsed.body_markdown,
      source: cand.source,
      resolved_path: resolved,
      loaded_at: Date.now(),
    };

    const existing = byRealpath.get(resolved);
    if (!existing) {
      byRealpath.set(resolved, skill);
    } else if (SOURCE_PRIORITY[cand.source] > SOURCE_PRIORITY[existing.source]) {
      // Same realpath, higher precedence wins. (Symlink dedup path.)
      byRealpath.set(resolved, skill);
      opts.logger?.(
        `skills: symlink dedup — ${resolved} winner=${cand.source} over=${existing.source}`,
      );
    }
    // else: lower precedence loses silently.
    // (Note: candidate `expectedName` is not enforced against frontmatter.name
    //  in v2 — legacy v1 loader does that; here we trust the frontmatter and
    //  let name-collision dedup handle disagreements.)
    void cand.expectedName;
  }

  // Second-pass dedup: same `name` across different realpaths. Project > user
  // > bundled. Log at warn when a collision is dropped.
  const byName = new Map<string, SkillV2>();
  for (const skill of byRealpath.values()) {
    const existing = byName.get(skill.name);
    if (!existing) {
      byName.set(skill.name, skill);
      continue;
    }
    if (SOURCE_PRIORITY[skill.source] > SOURCE_PRIORITY[existing.source]) {
      opts.logger?.(
        `skills: name collision for "${skill.name}" — ${skill.source} wins over ${existing.source} (${existing.resolved_path})`,
      );
      byName.set(skill.name, skill);
    } else {
      opts.logger?.(
        `skills: name collision for "${skill.name}" — ${existing.source} kept; ${skill.source} (${skill.resolved_path}) dropped`,
      );
    }
  }

  return Array.from(byName.values()).sort((a, b) => a.name.localeCompare(b.name));
}
