/**
 * S07 — skill registry. Closure factory; owns the discovered skill list and
 * the last-reloaded cwd. Activation is always computed at query time (never
 * persisted) so `activeFor()` reflects the live cwd + role without a
 * refresh API.
 *
 * Emits `skills_reloaded` on every successful `reload()` — the runtime
 * rebroadcasts to the RPC event stream.
 */

import type { HookEventName, HookSpec } from "../hooks/index.js";
import { globMatch } from "../permissions/rules.js";
import { discoverSkills, type DiscoveryOpts } from "./discovery.js";
import type { SkillV2 } from "./types.js";

export interface SkillRegistryOpts {
  configRoot: string;
  cwd: string;
  bundledDir?: string;
  logger?: (msg: string) => void;
  emit?: (event: string, payload: Record<string, unknown>) => void;
}

export interface SkillRegistry {
  /** Re-run discovery rooted at `cwd`. Replaces internal skill list. */
  reload(cwd: string): Promise<void>;
  /** Skills whose `paths` match `cwd` and whose `allowedRoles` match role. */
  activeFor(ctx: { cwd: string; agent_role: string }): SkillV2[];
  /** Full discovered list, regardless of active state. */
  listAll(): SkillV2[];
  /** Look up one skill by name. */
  get(name: string): SkillV2 | undefined;
  /** Merged hooks spec from all currently-active skills in ctx. */
  activeHooksSpec(
    ctx: { cwd: string; agent_role: string },
  ): Partial<Record<HookEventName, HookSpec[]>>;
  /** Last-reloaded cwd (what the current skill list was discovered against). */
  currentCwd(): string;
}

function pathMatches(patterns: readonly string[] | undefined, cwd: string): boolean {
  if (!patterns || patterns.length === 0) return true;
  for (const p of patterns) {
    if (globMatch(p, cwd)) return true;
  }
  return false;
}

function roleMatches(
  roles: readonly string[] | undefined,
  agent_role: string,
): boolean {
  if (!roles || roles.length === 0) return true;
  return roles.includes(agent_role);
}

export function createSkillRegistry(opts: SkillRegistryOpts): SkillRegistry {
  let skills: SkillV2[] = [];
  let currentCwd = opts.cwd;

  async function reload(cwd: string): Promise<void> {
    currentCwd = cwd;
    const discoveryOpts: DiscoveryOpts = { configRoot: opts.configRoot, cwd };
    if (opts.bundledDir !== undefined) discoveryOpts.bundledDir = opts.bundledDir;
    if (opts.logger) discoveryOpts.logger = opts.logger;
    if (opts.emit) discoveryOpts.emit = opts.emit;
    const next = await discoverSkills(discoveryOpts);
    skills = next;

    const sources: { bundled: number; user: number; project: number } = {
      bundled: 0,
      user: 0,
      project: 0,
    };
    for (const s of next) sources[s.source] += 1;

    opts.emit?.("skills_reloaded", {
      active_count: next.length,
      cwd,
      sources,
    });
  }

  function activeFor(ctx: { cwd: string; agent_role: string }): SkillV2[] {
    return skills.filter(
      (s) =>
        pathMatches(s.frontmatter.paths, ctx.cwd) &&
        roleMatches(s.frontmatter.allowedRoles, ctx.agent_role),
    );
  }

  function activeHooksSpec(
    ctx: { cwd: string; agent_role: string },
  ): Partial<Record<HookEventName, HookSpec[]>> {
    const out: Partial<Record<HookEventName, HookSpec[]>> = {};
    for (const skill of activeFor(ctx)) {
      const hooks = skill.frontmatter.hooks;
      if (!hooks) continue;
      for (const [event, specs] of Object.entries(hooks) as Array<
        [HookEventName, HookSpec[] | undefined]
      >) {
        if (!specs || specs.length === 0) continue;
        const existing = out[event] ?? [];
        out[event] = [...existing, ...specs];
      }
    }
    return out;
  }

  return {
    reload,
    activeFor,
    listAll: () => [...skills],
    get: (name: string) => skills.find((s) => s.name === name),
    activeHooksSpec,
    currentCwd: () => currentCwd,
  };
}
