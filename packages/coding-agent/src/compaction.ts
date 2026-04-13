import type { Message } from "@oni.bot/core/messages";
import type { LLMStreamDriver } from "./llm-driver.js";
import type { Settings, ThinkingLevel } from "./types.js";
import type { CodingAgentState } from "./state.js";
import {
  selectTemplate,
  renderTemplate,
  ROOT_FOLD_TEMPLATE,
} from "./compaction-templates.js";

/**
 * Total-token estimate for a message list. Cheap conservative heuristic:
 * chars/4, plus a ~3-token overhead per message to approximate role framing.
 * Real providers return `usage.input_tokens` after a call; when that's
 * available, prefer it over this estimator.
 */
export function estimateTokens(messages: readonly Message[]): number {
  let total = 0;
  for (const m of messages) {
    total += 3;
    const content = typeof m.content === "string" ? m.content : JSON.stringify(m.content);
    total += Math.ceil(content.length / 4);
  }
  return total;
}

export type ShouldCompactInput = {
  contextTokens: number;
  contextWindow: number;
  reserveTokens: number;
};

/** Returns true when the current context is within `reserveTokens` of the window. */
export function shouldCompact(i: ShouldCompactInput): boolean {
  return i.contextTokens > i.contextWindow - i.reserveTokens;
}

export type CompactionTrigger = "threshold" | "overflow" | "manual";

/** S08 — role-based template selection mirrors state.agent_role. */
export type CompactionRole = CodingAgentState["agent_role"];

/**
 * S08 — synthetic tool-result entry injected after the summary. `reason`
 * distinguishes read-captured vs. edit-captured freshness so hook scripts
 * can filter restorations by origin.
 */
export type RestoredFileEntry = {
  path: string;
  bytes: number;
  tool_call_id: string;
  reason: "read" | "edit";
};

export type CompactionInput = {
  messages: Message[];
  trigger: CompactionTrigger;
  settings: Settings;
  driver: LLMStreamDriver;
  modelName: string;
  thinkingLevel: ThinkingLevel;
  customInstructions?: string | undefined;
  /** True when a registered extension supplied the summary instead of us. */
  fromHook?: boolean;
  /** S08 — role of the executing agent; drives template selection. */
  agentRole: CompactionRole;
  /** S08 — escalation level applied by the node BEFORE calling compact. */
  escalationLevel: 0 | 1 | 2 | 3;
  /** S08 — effective `keep_recent_tokens` (post-escalation). */
  keepRecentApplied: number;
  /** S08 — extracted from `messages[0]` by the node; null if no prior. */
  priorSummary?: string | null;
  /** S08 — resolved cheap-model driver; when present, routes summarization to this driver. */
  summaryDriver?: LLMStreamDriver;
  /** S08 — the model name sent to `summaryDriver.stream({ model })`; also echoed in hook payload. */
  summaryModelName?: string;
};

export type CompactionResult = {
  /** New message array: summary message + kept tail (file restoration is applied at the node layer). */
  messages: Message[];
  /** Index into the original `messages` — first message we KEPT. */
  firstKeptIndex: number;
  /** Serialized summary text (for session-entry payloads). */
  summary: string;
  trigger: CompactionTrigger;
  fromHook: boolean;
  /** S08 — echo of inputs for downstream persistence/hooks. */
  agentRole: CompactionRole;
  escalationLevel: 0 | 1 | 2 | 3;
  /** S08 — filled at the node layer (root path only). Always `[]` here. */
  restoredFiles: RestoredFileEntry[];
  /** S08 — subagent-only. Null on other roles. */
  brief: string | null;
};

/**
 * Find the oldest index k such that the trailing slice messages[k..] still
 * has at least `keepRecentTokens` worth of content. Result is always in
 * [0, messages.length). Returns 0 when the whole list fits under the budget.
 */
export function findCutPoint(messages: readonly Message[], keepRecentTokens: number): number {
  if (messages.length === 0) return 0;
  let recent = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    recent += estimateTokens([messages[i] as Message]);
    if (recent >= keepRecentTokens) return i;
  }
  return 0;
}

/**
 * S08 — detect a prior `<conversation_summary>` block in `messages[0]` and
 * return the inner text. Returns `null` if `messages[0]` is missing, not a
 * user message, or doesn't contain the summary wrapper.
 *
 * The node drops the matched message from the input stream before calling
 * `compact()` so the fold template sees the prior summary via its system
 * prompt, not as a duplicate message (OQ-3).
 */
export function extractPriorSummary(messages: readonly Message[]): string | null {
  const first = messages[0];
  if (!first) return null;
  const content = typeof first.content === "string" ? first.content : "";
  const m = /<conversation_summary>([\s\S]*?)<\/conversation_summary>/.exec(content);
  if (!m) return null;
  return (m[1] ?? "").trim();
}

/** S08 — convenience helper mirroring `extractPriorSummary` but returning a boolean. */
export function hasPriorSummary(messages: readonly Message[]): boolean {
  return extractPriorSummary(messages) !== null;
}

/**
 * S08 — count approximate output tokens for a summary string using the same
 * chars/4 heuristic as `estimateTokens`. No role overhead because a summary
 * is raw text.
 */
function estimateOutputTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

/**
 * Drive a single summarization call. When `summaryDriver` is set the node's
 * resolved cheaper driver handles the stream; otherwise the primary turn
 * driver is used. Summarization always runs at `thinking: "off"` regardless
 * of turn settings (OQ-5 — cheap models often don't support extended
 * thinking; it's also unnecessary overhead for summarization).
 */
async function driveSummary(
  input: CompactionInput,
  precut: Message[],
  systemOverride: string,
): Promise<string> {
  const driver = input.summaryDriver ?? input.driver;
  const model = input.summaryDriver && input.summaryModelName
    ? input.summaryModelName
    : input.modelName;
  let out = "";
  for await (const ev of driver.stream({
    system: systemOverride,
    messages: precut,
    tools: [],
    model,
    thinking: "off",
  })) {
    if (ev.type === "text_delta") out += ev.text;
    if (ev.type === "stop") break;
  }
  return out.trim();
}

/** Build the system prompt for a compaction call, respecting role + prior. */
function buildSystemPrompt(input: CompactionInput, stricter = false): string {
  const hasPrior = typeof input.priorSummary === "string" && input.priorSummary.length > 0;
  const baseTemplate = selectTemplate(input.agentRole, hasPrior);
  // For the subagent path the budget is the (smaller) brief cap; other roles
  // use the normal max_summary_tokens.
  const maxTokens =
    input.agentRole === "subagent"
      ? input.settings.compaction.subagent_brief_max_tokens
      : input.settings.compaction.max_summary_tokens;
  let system = renderTemplate(baseTemplate, {
    maxSummaryTokens: maxTokens,
    priorSummary: input.priorSummary ?? "",
  });
  if (stricter) {
    system += `\n\nSTRICT: your previous attempt exceeded the ${maxTokens}-token budget. Compress aggressively. Stay strictly under ${maxTokens} tokens. Prefer shorter phrasing; drop marginal detail.`;
  }
  if (input.customInstructions) {
    system += `\n\nAdditional user instructions:\n${input.customInstructions}`;
  }
  return system;
}

/**
 * Truncate a string to roughly `maxTokens` tokens using the same chars/4
 * heuristic. Appends a short marker to make the truncation visible in logs.
 */
function truncateToTokenBudget(text: string, maxTokens: number): string {
  const cap = Math.max(0, maxTokens * 4);
  if (text.length <= cap) return text;
  // Cut on the last whitespace before cap where possible for readability.
  const head = text.slice(0, cap);
  const lastSpace = head.lastIndexOf(" ");
  const cut = lastSpace > cap * 0.8 ? lastSpace : cap;
  return head.slice(0, cut) + " …[truncated]";
}

/**
 * Produce a compacted message list. When fromHook=true the caller has
 * already supplied the summary text via `customInstructions` and no LLM
 * call is made.
 *
 * S08 extensions:
 *   - Selects template by `agentRole` + presence of `priorSummary` (fold vs.
 *     regenerate vs. brief vs. coordinator).
 *   - Routes through `summaryDriver` when the node resolved one.
 *   - Uses `keepRecentApplied` (post-escalation) as the cut budget, not
 *     `settings.compaction.keep_recent_tokens` directly.
 *   - Enforces `max_summary_tokens` with a single retry using a stricter
 *     system prompt; falls back to hard truncation if the retry still overshoots.
 */
export async function compact(input: CompactionInput): Promise<CompactionResult> {
  const cut = findCutPoint(input.messages, input.keepRecentApplied);
  const precut = input.messages.slice(0, cut);
  const kept = input.messages.slice(cut);

  const fromHook = Boolean(input.fromHook);
  const maxTokens =
    input.agentRole === "subagent"
      ? input.settings.compaction.subagent_brief_max_tokens
      : input.settings.compaction.max_summary_tokens;

  let summary: string;
  if (fromHook) {
    summary = (input.customInstructions ?? "").trim();
  } else {
    const first = await driveSummary(input, precut, buildSystemPrompt(input, false));
    if (estimateOutputTokens(first) <= maxTokens) {
      summary = first;
    } else {
      // Retry once with a stricter system prompt (OQ-summary-retry).
      const retry = await driveSummary(input, precut, buildSystemPrompt(input, true));
      summary = estimateOutputTokens(retry) <= maxTokens
        ? retry
        : truncateToTokenBudget(retry, maxTokens);
    }
  }
  if (summary.length === 0) summary = "(no summary produced)";

  // Summary message wraps role-appropriate content. For subagent we keep the
  // same <conversation_summary> marker so downstream prior-summary detection
  // still works when a subagent's own session grows further; the result
  // brief itself is also written to `state.subagent_brief` by the node.
  const summaryMessage: Message = {
    id: `summary-${Date.now()}`,
    role: "user",
    content: `<conversation_summary>\n${summary}\n</conversation_summary>`,
  };

  return {
    messages: [summaryMessage, ...kept],
    firstKeptIndex: cut,
    summary,
    trigger: input.trigger,
    fromHook,
    agentRole: input.agentRole,
    escalationLevel: input.escalationLevel,
    restoredFiles: [],
    brief: input.agentRole === "subagent" ? summary : null,
  };
}

// Re-export the fold template identifier so integration tests can assert the
// fold path was picked without importing the template module directly.
export { ROOT_FOLD_TEMPLATE };
