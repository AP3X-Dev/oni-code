/**
 * S07 — Skills v2 barrel. Named exports only.
 */

export type {
  SkillSource,
  ArgumentSpec,
  SwarmTopologySpec,
  SkillFrontmatter,
  SkillV2,
  SkillSummary,
} from "./types.js";
export { parseSkillFile } from "./frontmatter.js";
export type { ParseResult } from "./frontmatter.js";
export { discoverSkills } from "./discovery.js";
export type { DiscoveryOpts } from "./discovery.js";
export { createSkillRegistry } from "./registry.js";
export type { SkillRegistry, SkillRegistryOpts } from "./registry.js";
export { substituteArguments } from "./substitute.js";
export type { SubstituteResult } from "./substitute.js";
export { mergeHooksWithSkills } from "./hooks-merge.js";
