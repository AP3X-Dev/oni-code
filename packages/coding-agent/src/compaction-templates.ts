/**
 * S08 — compaction prompt templates.
 *
 * Templates are chosen by the (agent_role, hasPriorSummary) pair so the
 * summarizer can emit role-appropriate output:
 *
 *   - `root`        + no prior → `ROOT_SUMMARY_TEMPLATE` (regenerate)
 *   - `root`        + prior    → `ROOT_FOLD_TEMPLATE`    (iterative fold)
 *   - `subagent`    + any       → `SUBAGENT_BRIEF_TEMPLATE` (result brief)
 *   - `coordinator` + any       → `COORDINATOR_SUMMARY_TEMPLATE` (tagged stub)
 *
 * Each template has two interpolation points:
 *   - `{maxSummaryTokens}` — target cap for output length
 *   - `{priorSummary}`     — verbatim prior-summary text (fold only)
 *
 * Callers substitute these via `renderTemplate()` before sending to the
 * summarizer driver. Templates are pure strings — no I/O, no state.
 */

import type { CodingAgentState } from "./state.js";

export type CompactionRole = CodingAgentState["agent_role"];

// ---------------------------------------------------------------------------
// Templates
// ---------------------------------------------------------------------------

/** S08 — root role, no prior summary: regenerate from the pre-cut block. */
export const ROOT_SUMMARY_TEMPLATE = `You are a summarizer.
Produce a concise prose summary of the conversation so far, preserving:
- User's original goal
- Decisions made so far
- Files touched and key edits
- Open follow-ups / unresolved questions

Stay under {maxSummaryTokens} tokens. Emit plain prose, no headers.`;

/**
 * S08 — root role with a prior summary already present: fold the new chunk
 * INTO the prior summary. Per OQ-3, the prior summary is dropped from the
 * message stream before this template is used so the summarizer does not
 * see it twice.
 */
export const ROOT_FOLD_TEMPLATE = `You are updating a running conversation summary. You have:
1. A prior summary (may be partial).
2. A new chunk of conversation (follows as regular messages).

Produce a single updated summary that:
- Preserves content from the prior summary unless the new chunk explicitly invalidates it
- Integrates new decisions, new files touched, new open questions
- Stays under {maxSummaryTokens} tokens
- Uses plain prose, no headers

Prior summary:
<prior>
{priorSummary}
</prior>`;

/**
 * S08 — subagent role: emit a structured parent-consumable result brief.
 * Format chosen per OQ-4 (structured prose with `-` prefixes beats YAML/JSON
 * for LLM-friendliness while still being regex-parseable by the S12 consumer).
 */
export const SUBAGENT_BRIEF_TEMPLATE = `You are a subagent producing a result brief for the parent agent.
Emit exactly this structure, no prose outside:

- task: <one-line restatement of what you were asked to do>
- completed: <comma-separated list of accomplishments, or "none">
- findings: <key outputs/observations, or "none">
- blockers: <any unresolved issues, or "none">

Stay under {maxSummaryTokens} tokens. No preamble, no markdown headers.`;

/**
 * S08 — coordinator role: tagged stub for S13. Behaves like root in S08
 * (no workers map exists yet) but the distinct template lets hook scripts
 * observe the role and lets S13 swap content without changing the selector.
 */
export const COORDINATOR_SUMMARY_TEMPLATE = `You are a coordinator summarizer.
Produce a concise prose summary of the coordinator's session so far, preserving:
- User's original goal
- Decisions made so far
- Per-worker status (short lines; leave empty if no workers are tracked yet)
- Open follow-ups / unresolved questions

Stay under {maxSummaryTokens} tokens. Emit plain prose, no headers.`;

// ---------------------------------------------------------------------------
// Selector
// ---------------------------------------------------------------------------

/**
 * Pick the appropriate template for the (role, hasPriorSummary) pair.
 *
 * Subagent and coordinator templates intentionally ignore `hasPriorSummary`
 * in S08 — subagent briefs are one-shot (brief replaces prior brief) and
 * coordinator folding is reserved for S13.
 */
export function selectTemplate(
  role: CompactionRole,
  hasPriorSummary: boolean,
): string {
  switch (role) {
    case "subagent":
      return SUBAGENT_BRIEF_TEMPLATE;
    case "coordinator":
      return COORDINATOR_SUMMARY_TEMPLATE;
    case "root":
    default:
      return hasPriorSummary ? ROOT_FOLD_TEMPLATE : ROOT_SUMMARY_TEMPLATE;
  }
}

/**
 * Interpolate `{maxSummaryTokens}` and `{priorSummary}` into a template.
 * Missing values are rendered as an empty string.
 */
export function renderTemplate(
  template: string,
  values: { maxSummaryTokens?: number; priorSummary?: string | null },
): string {
  return template
    .replace(/\{maxSummaryTokens\}/g, String(values.maxSummaryTokens ?? ""))
    .replace(/\{priorSummary\}/g, values.priorSummary ?? "");
}
