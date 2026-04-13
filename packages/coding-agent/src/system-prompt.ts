import { promises as fs } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { Settings, Skill, ThinkingLevel, ToolSchema } from "./types.js";
import { DEFAULT_SYSTEM_PROMPT } from "./defaults.js";
import { toPromptBlock } from "./skills.js";
import type { SkillV2 } from "./skills/types.js";

export type BuildSystemPromptInput = {
  cwd: string;
  configRoot: string;
  settings: Settings;
  skills: readonly Skill[];
  tools: readonly ToolSchema[];
  flags: {
    systemPrompt?: string;
    appendSystemPrompt?: string;
  };
  modelName: string;
  thinkingLevel: ThinkingLevel;
  /** Injected for deterministic tests. */
  now?: Date;
  /**
   * S07 — active Skills v2 for the current cwd + agent role. Rendered as an
   * "Available Skills" section; `disable-model-invocation` isn't a v2
   * concept (we just show every active skill). When omitted or empty, the
   * section is skipped.
   */
  activeSkillsV2?: readonly SkillV2[];
  /**
   * S10 — plan mode flags surfaced from state channels. When `planModeActive`
   * is true, the builder injects the "Plan Mode Active" banner telling the
   * model what it can and can't do and pointing to the plan file path.
   */
  planModeActive?: boolean;
  /** S10 — resolved plan file path; shown in the banner. */
  planFilePath?: string;
  /**
   * S11 — active (non-terminal) task count surfaced from the task_counts
   * state channel. When > 0, the builder injects an "Active Tasks" banner
   * pointing at TaskList/TaskUpdate. Driven by `activeTaskBreakdown` for
   * labelled counts; the cache key only factors `activeTaskCount` +
   * `activeTaskInProgress` (see `system-prompt-cache.ts`) so finer churn
   * doesn't force rebuilds.
   */
  activeTaskCount?: number;
  /** S11 — breakdown for the banner text ({N} pending, {M} in progress). */
  activeTaskBreakdown?: {
    pending: number;
    in_progress: number;
    completed: number;
    failed: number;
    cancelled: number;
  };
  /**
   * S12-minimal — agent role surfaced from `state.agent_role`. When
   * `"subagent"`, the builder injects the "Subagent Context" banner so the
   * model knows it was spawned by a parent. `"coordinator"` deferred to
   * S13/S14 (kept in the enum so consumers don't need to type-guard).
   */
  agentRole?: "root" | "subagent" | "coordinator";
  /** S12-minimal — parent_agent_id surfaced in the banner when known. */
  parentAgentId?: string | null;
};

async function readIfExists(path: string): Promise<string | undefined> {
  try {
    return await fs.readFile(path, "utf8");
  } catch {
    return undefined;
  }
}

/**
 * Walk from `cwd` up to the filesystem root collecting every AGENTS.md and
 * CLAUDE.md that exists along the way. Returns root-first so cwd-specific
 * content appears last (conventional: closer-scope overrides farther-scope).
 */
async function collectProjectContextChain(cwd: string): Promise<string[]> {
  const collected: Array<{ depth: number; path: string; content: string }> = [];
  let dir = resolve(cwd);
  let depth = 0;
  for (;;) {
    for (const name of ["AGENTS.md", "CLAUDE.md"]) {
      const path = join(dir, name);
      const content = await readIfExists(path);
      if (content !== undefined) collected.push({ depth, path, content });
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
    depth += 1;
  }
  // Higher depth == farther from cwd == earlier. Sort descending by depth.
  collected.sort((a, b) => b.depth - a.depth);
  return collected.map(({ path, content }) => `<!-- ${path} -->\n${content.trim()}`);
}

/**
 * If `value` exists on disk as a file, return its content. Otherwise treat
 * `value` as literal text.
 */
async function valueOrFileContent(value: string): Promise<string> {
  // Heuristic: if it parses as an existing file, use that; else literal.
  try {
    const stat = await fs.stat(value);
    if (stat.isFile()) {
      return await fs.readFile(value, "utf8");
    }
  } catch {
    /* not a path — fall through */
  }
  return value;
}

function renderToolBlock(tools: readonly ToolSchema[]): string {
  if (tools.length === 0) return "";
  const lines: string[] = ["<available_tools>"];
  for (const t of tools) {
    lines.push("  <tool>");
    lines.push(`    <name>${t.name}</name>`);
    lines.push(`    <description>${t.description}</description>`);
    lines.push("  </tool>");
  }
  lines.push("</available_tools>");
  return lines.join("\n");
}

function renderFooter(input: BuildSystemPromptInput): string {
  const now = input.now ?? new Date();
  const isoDate = now.toISOString().slice(0, 10);
  return [
    "<environment>",
    `  <cwd>${input.cwd}</cwd>`,
    `  <date>${isoDate}</date>`,
    `  <model>${input.modelName}</model>`,
    `  <thinking_level>${input.thinkingLevel}</thinking_level>`,
    "</environment>",
  ].join("\n");
}

/**
 * Assemble the system prompt per PRP §8 precedence chain. Steps:
 *
 *   1. Default prompt
 *   2. --system-prompt replaces 1 entirely
 *   3. Else global `<configRoot>/SYSTEM.md` replaces 1
 *   4. Else project `.oni/SYSTEM.md` replaces 1
 *   5. Append global `<configRoot>/APPEND_SYSTEM.md` if present
 *   6. Append project `.oni/APPEND_SYSTEM.md` if present
 *   7. Append --append-system-prompt (text OR path)
 *   8. Append AGENTS.md / CLAUDE.md chain walked from cwd to root
 *   9. Append skills block (disable-model-invocation omitted by toPromptBlock)
 *  10. Append tool-use guidelines
 *  11. Append environment footer
 *
 * No {{var}} substitution — intentionally cheap; rebuild every turn.
 */
export async function buildSystemPrompt(input: BuildSystemPromptInput): Promise<string> {
  // Step 1–4: base prompt selection. Precedence (highest wins):
  //   flag.systemPrompt > settings.system_prompt.override > configRoot/SYSTEM.md
  //   > .oni/SYSTEM.md > DEFAULT_SYSTEM_PROMPT.
  let base = DEFAULT_SYSTEM_PROMPT;
  if (input.flags.systemPrompt !== undefined) {
    base = input.flags.systemPrompt;
  } else if (typeof input.settings.system_prompt?.override === "string") {
    base = input.settings.system_prompt.override;
  } else {
    const globalSystem = await readIfExists(join(input.configRoot, "SYSTEM.md"));
    if (globalSystem !== undefined) {
      base = globalSystem;
    } else {
      const projectSystem = await readIfExists(join(input.cwd, ".oni", "SYSTEM.md"));
      if (projectSystem !== undefined) base = projectSystem;
    }
  }

  const parts: string[] = [base.trim()];

  // Step 5: global APPEND_SYSTEM.md.
  const globalAppend = await readIfExists(join(input.configRoot, "APPEND_SYSTEM.md"));
  if (globalAppend !== undefined) parts.push(globalAppend.trim());

  // Step 6: project APPEND_SYSTEM.md.
  const projectAppend = await readIfExists(join(input.cwd, ".oni", "APPEND_SYSTEM.md"));
  if (projectAppend !== undefined) parts.push(projectAppend.trim());

  // Step 6.5: settings.system_prompt.append (file-based APPEND beats this in
  // scope ordering — closer-scope files win over settings — but the CLI flag
  // --append-system-prompt still trumps settings).
  if (typeof input.settings.system_prompt?.append === "string") {
    parts.push(input.settings.system_prompt.append.trim());
  }

  // Step 7: --append-system-prompt, either text or path.
  if (input.flags.appendSystemPrompt !== undefined) {
    const value = await valueOrFileContent(input.flags.appendSystemPrompt);
    parts.push(value.trim());
  }

  // Step 8: AGENTS.md / CLAUDE.md chain walk.
  const projectContext = await collectProjectContextChain(input.cwd);
  if (projectContext.length > 0) parts.push(projectContext.join("\n\n"));

  // Step 9: skills block.
  const skillsBlock = toPromptBlock(input.skills);
  if (skillsBlock) parts.push(skillsBlock);

  // Step 9b (S07): Skills v2 active set — compact human-readable section.
  const v2 = input.activeSkillsV2 ?? [];
  if (v2.length > 0) {
    const MAX = 20;
    const lines: string[] = ["## Available Skills", ""];
    const list = v2.length > MAX ? v2.slice(0, 10) : v2;
    for (const s of list) {
      const desc = s.frontmatter.description;
      const when = s.frontmatter.whenToUse
        ? `. When: ${s.frontmatter.whenToUse}`
        : "";
      lines.push(`- ${s.name}: ${desc}${when}`);
    }
    if (v2.length > MAX) {
      lines.push(
        `- (...${v2.length - 10} more; call list_skills RPC to enumerate)`,
      );
    }
    parts.push(lines.join("\n"));
  }

  // Step 10: tool-use guidelines.
  const toolBlock = renderToolBlock(input.tools);
  if (toolBlock) parts.push(toolBlock);

  // Step 10a2 (S12-minimal): subagent banner. When `agent_role === "subagent"`,
  // inject the "Subagent Context" section so the model knows it was spawned
  // by a parent. `parent_agent_id` surfaces when known. Coordinator banner
  // deferred to S13/S14.
  if (input.agentRole === "subagent") {
    const parent = input.parentAgentId ?? "parent";
    parts.push(
      [
        "## Subagent Context",
        "",
        `You are a subagent spawned by ${parent}. Your tool allowlist may be narrower than the parent's. Complete the task you were spawned for and return a concise summary via your final assistant message. Do not spawn subagents yourself unless SpawnSubagent is in your allowlist.`,
      ].join("\n"),
    );
  }

  // Step 10b (S10): plan-mode banner.
  if (input.planModeActive === true) {
    const planPath = input.planFilePath ?? ".oni/plan.md";
    parts.push(
      [
        "## Plan Mode Active",
        "",
        `You are currently in plan mode. Write-side tools (bash, edit_file, write_file) are RESTRICTED to the plan file at ${planPath}. Use read-side tools (read_file, grep, find, ls) freely to investigate. When the plan is complete, call \`ExitPlanMode\` with \`approved: true\` to proceed with execution, or \`approved: false\` to abandon.`,
      ].join("\n"),
    );
  }

  // Step 10c (S11): active tasks banner. Shown whenever the non-terminal
  // task count is greater than zero so the model stays aware of its
  // outstanding todo list.
  const activeTaskCount = input.activeTaskCount ?? 0;
  if (activeTaskCount > 0) {
    const b = input.activeTaskBreakdown;
    const pending = b?.pending ?? 0;
    const inProgress = b?.in_progress ?? 0;
    const completed = b?.completed ?? 0;
    parts.push(
      [
        `## Active Tasks (${activeTaskCount})`,
        "",
        `${pending} pending, ${inProgress} in progress, ${completed} complete.`,
        "Use TaskList to inspect, TaskUpdate to change status. Mark your current work in_progress before starting.",
      ].join("\n"),
    );
  }

  // Step 11: footer.
  parts.push(renderFooter(input));

  return parts.filter((p) => p.length > 0).join("\n\n");
}
