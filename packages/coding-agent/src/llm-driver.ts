import type { Message } from "@oni.bot/core/messages";
import type { ThinkingLevel, ToolSchema } from "./types.js";

export type DriverRequest = {
  system: string;
  messages: Message[];
  tools: ToolSchema[];
  model: string;
  thinking: ThinkingLevel;
  signal?: AbortSignal;
};

export type DriverEvent =
  | { type: "text_delta"; text: string }
  | { type: "thinking_delta"; text: string }
  | { type: "tool_call"; id: string; name: string; args: Record<string, unknown> }
  | { type: "stop"; reason: "end_turn" | "tool_use" | "max_tokens" | "refusal" | "error"; usage?: { input_tokens: number; output_tokens: number } }
  | { type: "overflow" };

export interface LLMStreamDriver {
  /** Stream a response for the given request as an async iterable of events. */
  stream(req: DriverRequest): AsyncIterable<DriverEvent>;
}

/**
 * Test driver that plays back a pre-built sequence of events. Each call to
 * `stream()` emits one "script" — the factory wraps a list of scripts so
 * successive graph turns see the next script.
 */
export class MockDriver implements LLMStreamDriver {
  private index = 0;
  constructor(private readonly scripts: readonly DriverEvent[][]) {}

  reset(): void {
    this.index = 0;
  }

  async *stream(): AsyncIterable<DriverEvent> {
    const script = this.scripts[this.index] ?? [];
    this.index += 1;
    for (const ev of script) {
      yield ev;
    }
  }
}
