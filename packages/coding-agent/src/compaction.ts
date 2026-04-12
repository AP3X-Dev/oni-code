import type { Message } from "@oni.bot/core/messages";
import type { LLMStreamDriver } from "./llm-driver.js";
import type { Settings, ThinkingLevel } from "./types.js";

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
};

export type CompactionResult = {
  /** New message array: summary message + kept tail. */
  messages: Message[];
  /** Index into the original `messages` — first message we KEPT. */
  firstKeptIndex: number;
  /** Serialized summary text (for session-entry payloads). */
  summary: string;
  trigger: CompactionTrigger;
  fromHook: boolean;
};

const SUMMARIZATION_PROMPT = `You are a summarizer.
Produce a concise prose summary of the conversation so far, preserving:
- User's original goal
- Files touched and key decisions
- Open follow-ups
Emit plain prose, no headers, under 400 words.`;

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

async function driveSummary(
  input: CompactionInput,
  precut: Message[],
): Promise<string> {
  let system = SUMMARIZATION_PROMPT;
  if (input.customInstructions) {
    system += `\n\nAdditional user instructions:\n${input.customInstructions}`;
  }
  let out = "";
  for await (const ev of input.driver.stream({
    system,
    messages: precut,
    tools: [],
    model: input.modelName,
    thinking: input.thinkingLevel,
  })) {
    if (ev.type === "text_delta") out += ev.text;
    if (ev.type === "stop") break;
  }
  return out.trim() || "(no summary produced)";
}

/**
 * Produce a compacted message list. When fromHook=true the caller has
 * already supplied the summary text via `customInstructions` and no LLM
 * call is made.
 */
export async function compact(input: CompactionInput): Promise<CompactionResult> {
  const keepRecent = input.settings.compaction.keep_recent_tokens;
  const cut = findCutPoint(input.messages, keepRecent);
  const precut = input.messages.slice(0, cut);
  const kept = input.messages.slice(cut);

  const fromHook = Boolean(input.fromHook);
  const summary = fromHook
    ? (input.customInstructions ?? "").trim()
    : await driveSummary(input, precut);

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
  };
}
