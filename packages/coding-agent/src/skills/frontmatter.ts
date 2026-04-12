/**
 * S07 — skill frontmatter parser + normalizer.
 *
 * Reuses the already-present `gray-matter` dependency to avoid adding a
 * runtime dep (NFR-3). Output is normalized into `SkillFrontmatter` with
 * strict validation on `name` and `description`; arrays/maps/nested objects
 * pass through as-is. Malformed YAML and missing required fields surface
 * as `errors` strings (one per problem) so discovery can emit a
 * `skill_load_error` event per bad skill.
 */

import matter from "gray-matter";
import type {
  ArgumentSpec,
  SkillFrontmatter,
  SwarmTopologySpec,
} from "./types.js";
import type { HookEventName, HookSpec } from "../hooks/index.js";

export interface ParseResult {
  /** Undefined when validation fails; consult `errors`. */
  frontmatter?: SkillFrontmatter;
  body_markdown: string;
  errors: string[];
}

function asString(v: unknown): string | undefined {
  return typeof v === "string" ? v : undefined;
}

function asStringArray(v: unknown): string[] | undefined {
  if (!Array.isArray(v)) return undefined;
  const out: string[] = [];
  for (const item of v) {
    if (typeof item === "string") out.push(item);
  }
  return out;
}

function asRoleArray(
  v: unknown,
): Array<"root" | "subagent" | "coordinator"> | undefined {
  if (!Array.isArray(v)) return undefined;
  const out: Array<"root" | "subagent" | "coordinator"> = [];
  for (const item of v) {
    if (item === "root" || item === "subagent" || item === "coordinator") {
      out.push(item);
    }
  }
  return out;
}

function asArgumentsSpec(v: unknown): ArgumentSpec[] | undefined {
  if (!Array.isArray(v)) return undefined;
  const out: ArgumentSpec[] = [];
  for (const item of v) {
    if (typeof item !== "object" || item === null) continue;
    const rec = item as Record<string, unknown>;
    const name = asString(rec.name);
    if (!name) continue;
    const entry: ArgumentSpec = { name };
    const desc = asString(rec.description);
    if (desc !== undefined) entry.description = desc;
    const def = asString(rec.default);
    if (def !== undefined) entry.default = def;
    out.push(entry);
  }
  return out;
}

function asHookSpec(v: unknown): HookSpec | undefined {
  if (typeof v !== "object" || v === null) return undefined;
  const rec = v as Record<string, unknown>;
  const command = asString(rec.command);
  if (!command) return undefined;
  const out: HookSpec = { command };
  const name = asString(rec.name);
  if (name !== undefined) out.name = name;
  const timeout = rec.timeout_ms;
  if (typeof timeout === "number") out.timeout_ms = timeout;
  const cwd = asString(rec.cwd);
  if (cwd !== undefined) out.cwd = cwd;
  if (typeof rec.env === "object" && rec.env !== null) {
    const envOut: Record<string, string> = {};
    for (const [k, vv] of Object.entries(rec.env as Record<string, unknown>)) {
      if (typeof vv === "string") envOut[k] = vv;
    }
    out.env = envOut;
  }
  if (typeof rec.matcher === "object" && rec.matcher !== null) {
    const m = rec.matcher as Record<string, unknown>;
    const matcher: NonNullable<HookSpec["matcher"]> = {};
    if (typeof m.tool === "string" || Array.isArray(m.tool)) {
      matcher.tool = m.tool as string | string[];
    }
    if (typeof m.path === "string" || Array.isArray(m.path)) {
      matcher.path = m.path as string | string[];
    }
    out.matcher = matcher;
  }
  const roles = asRoleArray(rec.onlyOnRoles);
  if (roles !== undefined) out.onlyOnRoles = roles;
  return out;
}

function asHooksMap(
  v: unknown,
): Partial<Record<HookEventName, HookSpec[]>> | undefined {
  if (typeof v !== "object" || v === null) return undefined;
  const out: Partial<Record<HookEventName, HookSpec[]>> = {};
  for (const [eventName, specs] of Object.entries(v as Record<string, unknown>)) {
    if (!Array.isArray(specs)) continue;
    const parsed: HookSpec[] = [];
    for (const raw of specs) {
      const spec = asHookSpec(raw);
      if (spec) parsed.push(spec);
    }
    if (parsed.length > 0) out[eventName as HookEventName] = parsed;
  }
  return out;
}

function asSwarmTopology(v: unknown): SwarmTopologySpec | undefined {
  if (typeof v !== "object" || v === null) return undefined;
  const rec = v as Record<string, unknown>;
  const topology = rec.topology;
  const tasks = rec.tasks;
  if (
    topology !== "fan_out" &&
    topology !== "sequential" &&
    topology !== "debate" &&
    topology !== "race"
  ) {
    return undefined;
  }
  if (typeof tasks !== "number") return undefined;
  const out: SwarmTopologySpec = { topology, tasks };
  for (const [k, val] of Object.entries(rec)) {
    if (k === "topology" || k === "tasks") continue;
    out[k] = val;
  }
  return out;
}

/**
 * Parse a raw SKILL.md file string. Normalizes line endings (CRLF → LF),
 * extracts YAML frontmatter via `gray-matter`, and validates the
 * required/optional fields.
 */
export function parseSkillFile(raw: string): ParseResult {
  // Normalize line endings — gray-matter handles most cases but some edge
  // YAML constructs are LF-sensitive; normalize defensively.
  const normalized = raw.replace(/\r\n/g, "\n");

  const errors: string[] = [];
  let parsed: matter.GrayMatterFile<string>;
  try {
    parsed = matter(normalized);
  } catch (e) {
    errors.push(`malformed frontmatter: ${(e as Error).message}`);
    return { errors, body_markdown: normalized };
  }

  const body_markdown = parsed.content;
  const data = (parsed.data ?? {}) as Record<string, unknown>;

  const name = asString(data.name);
  if (!name) {
    errors.push('frontmatter "name" is required (string)');
  }
  const description = asString(data.description);
  if (!description) {
    errors.push('frontmatter "description" is required (string)');
  }
  if (!name || !description) {
    return { errors, body_markdown };
  }

  const frontmatter: SkillFrontmatter = { name, description };
  const whenToUse = asString(data.whenToUse);
  if (whenToUse !== undefined) frontmatter.whenToUse = whenToUse;
  const paths = asStringArray(data.paths);
  if (paths !== undefined) frontmatter.paths = paths;
  const allowedTools = asStringArray(data.allowedTools);
  if (allowedTools !== undefined) frontmatter.allowedTools = allowedTools;
  const allowedRoles = asRoleArray(data.allowedRoles);
  if (allowedRoles !== undefined) frontmatter.allowedRoles = allowedRoles;
  const argumentsSpec = asArgumentsSpec(data.arguments);
  if (argumentsSpec !== undefined) frontmatter.arguments = argumentsSpec;
  const hooks = asHooksMap(data.hooks);
  if (hooks !== undefined) frontmatter.hooks = hooks;
  const model = asString(data.model);
  if (model !== undefined) frontmatter.model = model;
  const swarmTopology = asSwarmTopology(data.swarmTopology);
  if (swarmTopology !== undefined) frontmatter.swarmTopology = swarmTopology;

  return { frontmatter, body_markdown, errors };
}
