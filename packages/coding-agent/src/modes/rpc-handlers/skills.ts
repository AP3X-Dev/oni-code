/**
 * Opt-8 Item #7 — hooks + skills RPC handler group (S06 + S07).
 * Covers list_hooks (delegates when wired; returns empty list when
 * hook engine absent), list_skills (reads the SkillRegistry directly),
 * and invoke_skill (substituteArguments on the skill body).
 */

import type { RpcContext } from "../rpc.js";
import type { SkillSource, SkillSummary } from "../../skills/types.js";
import { substituteArguments } from "../../skills/substitute.js";

export async function listHooks(
  args: Record<string, unknown>,
  ctx: RpcContext,
): Promise<unknown> {
  // Unwired → empty list. Lets UIs probe for hooks without requiring
  // the runtime to always construct a hooks engine.
  if (typeof ctx.onListHooks !== "function") return { hooks: [] };
  const event = typeof args.event === "string" ? args.event : undefined;
  return ctx.onListHooks(event !== undefined ? { event } : {});
}

export async function listSkills(
  args: Record<string, unknown>,
  ctx: RpcContext,
): Promise<unknown> {
  if (!ctx.skillRegistry) return { skills: [] };
  const scopeArg = args.scope;
  const scope =
    scopeArg === "bundled" ||
    scopeArg === "user" ||
    scopeArg === "project" ||
    scopeArg === "all"
      ? (scopeArg as SkillSource | "all")
      : "all";
  const includeInactive = args.include_inactive === true;
  const cwd = typeof args.cwd === "string" ? args.cwd : ctx.runtimeCwd ?? process.cwd();
  const role = ctx.agentRole ?? "root";
  const all = ctx.skillRegistry.listAll();
  const activeSet = new Set(
    ctx.skillRegistry.activeFor({ cwd, agent_role: role }).map((s) => s.name),
  );
  const mapped: SkillSummary[] = all
    .filter((s) => scope === "all" || s.source === scope)
    .map((s) => {
      const active = activeSet.has(s.name);
      const summary: SkillSummary = {
        name: s.name,
        description: s.frontmatter.description,
        source: s.source,
        active,
      };
      if (s.frontmatter.whenToUse !== undefined) summary.whenToUse = s.frontmatter.whenToUse;
      if (s.frontmatter.paths !== undefined) summary.paths = [...s.frontmatter.paths];
      if (s.frontmatter.allowedRoles !== undefined) summary.allowedRoles = [...s.frontmatter.allowedRoles];
      if (s.frontmatter.arguments !== undefined) summary.arguments = s.frontmatter.arguments.map((a) => ({ ...a }));
      if (s.frontmatter.swarmTopology !== undefined) summary.swarmTopology = { ...s.frontmatter.swarmTopology };
      return summary;
    })
    .filter((s) => includeInactive || s.active);
  return { skills: mapped };
}

export async function invokeSkill(
  args: Record<string, unknown>,
  ctx: RpcContext,
): Promise<unknown> {
  if (!ctx.skillRegistry) throw new Error("skill registry not configured");
  const name = typeof args.name === "string" ? args.name : "";
  if (!name) throw new Error('"name" is required');
  const skill = ctx.skillRegistry.get(name);
  if (!skill) throw new Error(`skill not found: ${name}`);
  const role = ctx.agentRole ?? "root";
  const roles = skill.frontmatter.allowedRoles;
  if (roles && roles.length > 0 && !roles.includes(role)) {
    throw new Error(`skill "${name}" not available for role ${role}`);
  }
  const provided: Record<string, string> = {};
  if (args.args && typeof args.args === "object") {
    for (const [k, v] of Object.entries(args.args as Record<string, unknown>)) {
      if (typeof v === "string") provided[k] = v;
      else provided[k] = String(v);
    }
  }
  const sub = substituteArguments(skill.body_markdown, skill.frontmatter.arguments, provided);
  if (sub.missing_required.length > 0) {
    throw new Error(`missing required args: ${sub.missing_required.join(", ")}`);
  }
  return { content: sub.substituted };
}
