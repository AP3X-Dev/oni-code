import type { SessionEntry } from "./types.js";
import type { LLMStreamDriver } from "./llm-driver.js";
import type { ThinkingLevel } from "./types.js";

/**
 * LLM-backed summary provider for SessionStore.fork() and navigateTree({ summarize: true }).
 * Returns a concise prose summary of the abandoned / path entries.
 */
export function makeBranchSummaryProvider(opts: {
  driver: LLMStreamDriver;
  modelName: string;
  thinkingLevel: ThinkingLevel;
  /** Optional cap on how many bytes of payload we feed the summarizer. */
  maxInputChars?: number;
}): (entries: SessionEntry[]) => Promise<string> {
  const maxChars = opts.maxInputChars ?? 32_000;
  return async (entries) => {
    const transcript = entries
      .map((e) => {
        const payload = JSON.stringify(e.payload).slice(0, 500);
        return `[${e.kind}] ${payload}`;
      })
      .join("\n")
      .slice(-maxChars);

    let out = "";
    for await (const ev of opts.driver.stream({
      system:
        "You are a session branch summarizer. In <=120 words of plain prose, summarize the conversation branch below, emphasizing decisions and remaining open questions. No headers, no bullets.",
      messages: [
        {
          id: "branch-input",
          role: "user",
          content: transcript.length > 0 ? transcript : "(no entries to summarize)",
        },
      ],
      tools: [],
      model: opts.modelName,
      thinking: opts.thinkingLevel,
    })) {
      if (ev.type === "text_delta") out += ev.text;
      if (ev.type === "stop") break;
    }
    return out.trim() || "(empty branch summary)";
  };
}
