import { humanMessage } from "@oni.bot/core/messages";
import type { CodingAgentState } from "../state.js";
import { OutputGuard, type StdoutLike } from "../output-guard.js";

export type PrintFormat = "text" | "json";

export type PrintModeInput = {
  /** Compiled graph skeleton from compileCodingAgentGraph(). */
  compiled: {
    stream: (
      input: Partial<CodingAgentState>,
      opts: { threadId: string; streamMode: "custom" | "values" | "updates" | "debug" | "messages" },
    ) => AsyncIterable<PregelStreamEvent>;
  };
  threadId: string;
  initialMessage: string;
  format: PrintFormat;
  stdout: StdoutLike;
};

/** Subset of the pregel event shape this module inspects. */
export type PregelStreamEvent =
  | { event: "token"; token: string }
  | { event: "custom"; name: string; data: unknown }
  | { event: "messages"; data: { chunk: string; content: string; role: string; id: string } }
  | { event: string; [k: string]: unknown };

/**
 * Translate a single pregel stream event to the PRP §12.2 event shape.
 * Returns undefined when the event is ignored (e.g. intermediate messages
 * events we already cover via token + custom text_delta).
 */
export function translateEvent(raw: PregelStreamEvent): Record<string, unknown> | undefined {
  if (raw.event === "token" && "token" in raw) {
    return { type: "text_delta", text: raw.token };
  }
  if (raw.event === "custom" && "name" in raw) {
    const data = (raw as { data: unknown }).data ?? {};
    const base = { type: (raw as { name: string }).name };
    return { ...base, ...(typeof data === "object" && data !== null ? (data as Record<string, unknown>) : {}) };
  }
  return undefined;
}

/**
 * Run a single turn through the compiled graph, streaming events to stdout
 * in the requested format:
 *   - "text" → plain tokens, no control lines.
 *   - "json" → newline-delimited events matching PRP §12.2.
 *
 * Emits `message_start` before the first token and `message_end` on
 * completion for the JSON format. Closes by returning after the stream ends.
 */
export async function runPrintMode(input: PrintModeInput): Promise<void> {
  const guard = new OutputGuard({ target: input.stdout, jsonLines: input.format === "json" });

  if (input.format === "json") {
    guard.emit({ type: "message_start" });
  }

  let stopReason = "end_turn";
  const initial: Partial<CodingAgentState> = { messages: [humanMessage(input.initialMessage)] };
  for await (const ev of input.compiled.stream(initial, { threadId: input.threadId, streamMode: "custom" })) {
    const translated = translateEvent(ev as PregelStreamEvent);
    if (!translated) continue;
    if (translated.type === "message_end" && typeof translated.stop_reason === "string") {
      stopReason = translated.stop_reason;
    }
    guard.emit(translated);
  }

  if (input.format === "json") {
    guard.emit({ type: "message_end", stop_reason: stopReason });
  }
  guard.close();
}
