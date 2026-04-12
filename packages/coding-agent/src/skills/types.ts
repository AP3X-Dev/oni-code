/**
 * S07 — Skills v2 types. The "new" skill shape, parallel to the legacy
 * `types.ts` `Skill` (which remains for system-prompt rendering / SDK /
 * runtime state-channel compatibility). The legacy type stays; Skill v2
 * adds frontmatter, resolved path, and source discriminators.
 *
 * Kept implementation-free. Named exports only.
 */

import type { HookEventName, HookSpec } from "../hooks/index.js";

/** Which source directory a skill was discovered in. */
export type SkillSource = "bundled" | "user" | "project";

/** Positional argument spec surfaced to the model via frontmatter. */
export interface ArgumentSpec {
  name: string;
  description?: string;
  default?: string;
}

/**
 * Reserved-for-S13 swarm topology hint. Parsed + round-tripped through
 * `list_skills` in S07 but NEVER dispatched by S07 code — S13 wires the
 * dispatch path without a schema change.
 */
export interface SwarmTopologySpec {
  topology: "fan_out" | "sequential" | "debate" | "race";
  tasks: number;
  [extra: string]: unknown;
}

/**
 * Parsed frontmatter of a SKILL.md. All fields are optional at parse-time
 * EXCEPT `name` and `description` — a skill missing either is rejected at
 * discovery with a `skill_load_error` event and skipped.
 */
export interface SkillFrontmatter {
  name: string;
  description: string;
  whenToUse?: string;
  paths?: string[];
  allowedTools?: string[];
  allowedRoles?: Array<"root" | "subagent" | "coordinator">;
  arguments?: ArgumentSpec[];
  hooks?: Partial<Record<HookEventName, HookSpec[]>>;
  model?: string;
  swarmTopology?: SwarmTopologySpec;
}

/** Full discovered skill — frontmatter + body + provenance. */
export interface SkillV2 {
  name: string;
  frontmatter: SkillFrontmatter;
  body_markdown: string;
  source: SkillSource;
  /** Absolute, `realpath`-resolved path to the markdown file. */
  resolved_path: string;
  loaded_at: number;
}

/** Lightweight summary returned by `list_skills` RPC. */
export interface SkillSummary {
  name: string;
  description: string;
  source: SkillSource;
  whenToUse?: string;
  paths?: string[];
  allowedRoles?: string[];
  arguments?: ArgumentSpec[];
  swarmTopology?: SwarmTopologySpec;
  active: boolean;
}
