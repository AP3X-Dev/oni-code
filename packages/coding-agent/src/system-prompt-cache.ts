import { promises as fs } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { BuildSystemPromptInput } from "./system-prompt.js";

/**
 * Cache key = stable JSON fingerprint of every non-file input that affects
 * the assembled prompt. Changes in file CONTENT (not just path list) are
 * detected via mtime checks in `isValid` below, so `now` is excluded from
 * the key — it's informational-only (date header) and advancing the clock
 * should not force a rebuild.
 */
function fingerprint(input: BuildSystemPromptInput): string {
  return JSON.stringify({
    cwd: input.cwd,
    configRoot: input.configRoot,
    flags: input.flags,
    modelName: input.modelName,
    thinkingLevel: input.thinkingLevel,
    skillSig: input.skills.map((s) => ({ name: s.name, path: s.path, disabled: s.disableModelInvocation })),
    // S07 — Skills v2 active set factored into key so cwd change → rebuild.
    skillsV2Sig: (input.activeSkillsV2 ?? [])
      .map((s) => `${s.name}:${s.resolved_path}`)
      .sort(),
    toolSig: input.tools.map((t) => t.name),
    // settings.system_prompt.override/append change the base text, so include them.
    systemPromptOverride: input.settings.system_prompt?.override ?? null,
    systemPromptAppend: input.settings.system_prompt?.append ?? null,
    // S10 — plan-mode banner: flips the rendered prompt; must force a rebuild.
    planModeActive: input.planModeActive === true,
    planFilePath: input.planFilePath ?? null,
    // S11 — active-tasks banner. We only key on the non-terminal total +
    // in_progress split so background bookkeeping (completed tick-up) doesn't
    // force a rebuild every turn; flipping the pending → in_progress split
    // DOES rebuild because the banner copy changes.
    activeTaskCount: input.activeTaskCount ?? 0,
    activeTaskInProgress: input.activeTaskBreakdown?.in_progress ?? 0,
    // S12-minimal — agent_role surfaces the subagent banner. Rebuild on
    // role transitions (e.g. same runtime reused for root then subagent
    // would otherwise serve a stale root prompt). parentAgentId is NOT in
    // the key — its only effect is cosmetic text inside the banner.
    agentRole: input.agentRole ?? "root",
  });
}

/**
 * Discover all paths that `buildSystemPrompt` would read for this input.
 * Kept in sync with the read-set in `system-prompt.ts` — walk cwd → root
 * for AGENTS.md + CLAUDE.md, plus the two APPEND_SYSTEM.md locations, plus
 * the two SYSTEM.md override candidates.
 */
function candidatePaths(input: BuildSystemPromptInput): string[] {
  const paths: string[] = [];
  paths.push(join(input.configRoot, "SYSTEM.md"));
  paths.push(join(input.cwd, ".oni", "SYSTEM.md"));
  paths.push(join(input.configRoot, "APPEND_SYSTEM.md"));
  paths.push(join(input.cwd, ".oni", "APPEND_SYSTEM.md"));
  let dir = resolve(input.cwd);
  for (;;) {
    paths.push(join(dir, "AGENTS.md"));
    paths.push(join(dir, "CLAUDE.md"));
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return paths;
}

type MtimeMap = Map<string, number | null>;

async function collectMtimes(paths: readonly string[]): Promise<MtimeMap> {
  const map: MtimeMap = new Map();
  await Promise.all(
    paths.map(async (p) => {
      try {
        const st = await fs.stat(p);
        map.set(p, st.mtimeMs);
      } catch {
        map.set(p, null); // missing — still tracked so adds get detected
      }
    }),
  );
  return map;
}

function mapsEqual(a: MtimeMap, b: MtimeMap): boolean {
  if (a.size !== b.size) return false;
  for (const [k, v] of a) {
    if (b.get(k) !== v) return false;
  }
  return true;
}

type Entry = {
  fingerprint: string;
  system: string;
  mtimes: MtimeMap;
};

export type SystemPromptCache = {
  stats: { hits: number; misses: number; builds: number };
  get(
    input: BuildSystemPromptInput,
    build: (input: BuildSystemPromptInput) => Promise<string>,
  ): Promise<string>;
  invalidate(): void;
};

/**
 * Mtime-based cache for `buildSystemPrompt()`. Per-session — AgentRuntime /
 * SDK owns one instance, passes the same instance to every turn's
 * system-prompt-builder node.
 *
 * Cache hit = fingerprint matches previous call AND every candidate path's
 * mtime (or absence) matches. On miss, rebuild via the provided `build`
 * function and store the fresh result.
 *
 * Chokidar-backed invalidation is a future refinement — for now the
 * per-turn `fs.stat` fan-out is negligible (10–20 parallel stat calls,
 * under 1ms on local disk) and avoids the complexity of a persistent
 * watcher.
 */
export function makeSystemPromptCache(): SystemPromptCache {
  let entry: Entry | null = null;
  const stats = { hits: 0, misses: 0, builds: 0 };

  return {
    stats,
    async get(input, build) {
      const fp = fingerprint(input);
      const paths = candidatePaths(input);
      const mtimes = await collectMtimes(paths);

      if (entry && entry.fingerprint === fp && mapsEqual(entry.mtimes, mtimes)) {
        stats.hits += 1;
        return entry.system;
      }

      stats.misses += 1;
      stats.builds += 1;
      const system = await build(input);
      entry = { fingerprint: fp, system, mtimes };
      return system;
    },
    invalidate() {
      entry = null;
    },
  };
}
