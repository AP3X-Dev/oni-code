import type { LLMStreamDriver, DriverRequest, DriverEvent } from "../llm-driver.js";

/**
 * Minimal shape of the Anthropic stream event types we consume. Matches
 * `@anthropic-ai/sdk`'s RawMessageStreamEvent union at runtime.
 */
export type AnthropicStreamEvent =
  | { type: "message_start"; message?: unknown }
  | {
      type: "content_block_start";
      index: number;
      content_block: { type: "text" | "tool_use"; id?: string; name?: string };
    }
  | {
      type: "content_block_delta";
      index: number;
      delta: { type: "text_delta"; text: string } | { type: "input_json_delta"; partial_json: string };
    }
  | { type: "content_block_stop"; index: number }
  | {
      type: "message_delta";
      delta: { stop_reason: "end_turn" | "max_tokens" | "stop_sequence" | "tool_use" | null };
      usage?: { input_tokens?: number; output_tokens?: number };
    }
  | { type: "message_stop" };

/** Minimal client interface we need — matches Anthropic SDK's `messages.create` stream. */
export interface AnthropicClientLike {
  messages: {
    create(body: Record<string, unknown>, opts?: { signal?: AbortSignal }): Promise<AsyncIterable<AnthropicStreamEvent>>;
  };
}

type AnthropicRole = "user" | "assistant";
type AnthropicMessage = { role: AnthropicRole; content: unknown };

function mapMessages(req: DriverRequest): AnthropicMessage[] {
  const out: AnthropicMessage[] = [];
  for (const m of req.messages) {
    if (m.role === "system") continue; // system goes to top-level.
    if (m.role === "tool") {
      out.push({
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: m.tool_call_id,
            content: typeof m.content === "string" ? m.content : JSON.stringify(m.content),
          },
        ],
      });
      continue;
    }
    out.push({
      role: m.role === "assistant" ? "assistant" : "user",
      content: typeof m.content === "string" ? m.content : JSON.stringify(m.content),
    });
  }
  return out;
}

function mapTools(req: DriverRequest): Array<Record<string, unknown>> {
  return req.tools.map((t) => ({
    name: t.name,
    description: t.description,
    input_schema: t.parameters,
  }));
}

function mapStopReason(
  r: "end_turn" | "max_tokens" | "stop_sequence" | "tool_use" | null,
): DriverEvent & { type: "stop" } {
  const reason =
    r === "tool_use"
      ? "tool_use"
      : r === "max_tokens"
      ? "max_tokens"
      : r === "end_turn" || r === "stop_sequence"
      ? "end_turn"
      : "error";
  return { type: "stop", reason };
}

/**
 * LLMStreamDriver backed by Anthropic's Messages API. Accepts an injected
 * client so tests can supply a mock that yields a scripted event sequence;
 * production wiring instantiates `new Anthropic({ apiKey })` and passes it in.
 */
export class AnthropicDriver implements LLMStreamDriver {
  constructor(
    private readonly client: AnthropicClientLike,
    private readonly opts: { defaultMaxTokens?: number } = {},
  ) {}

  async *stream(req: DriverRequest): AsyncGenerator<DriverEvent> {
    const body: Record<string, unknown> = {
      model: req.model,
      max_tokens: this.opts.defaultMaxTokens ?? 8192,
      system: req.system,
      messages: mapMessages(req),
      stream: true,
    };
    if (req.tools.length > 0) body.tools = mapTools(req);
    const thinkingBudget = mapThinkingBudget(req.thinking);
    if (thinkingBudget) body.thinking = thinkingBudget;

    const iter = await this.client.messages.create(
      body,
      req.signal ? { signal: req.signal } : undefined,
    );

    const toolUses = new Map<number, { id: string; name: string; json: string }>();

    for await (const event of iter) {
      switch (event.type) {
        case "content_block_start":
          if (event.content_block.type === "tool_use") {
            toolUses.set(event.index, {
              id: event.content_block.id ?? "",
              name: event.content_block.name ?? "",
              json: "",
            });
          }
          break;
        case "content_block_delta":
          if (event.delta.type === "text_delta") {
            yield { type: "text_delta", text: event.delta.text };
          } else if (event.delta.type === "input_json_delta") {
            const b = toolUses.get(event.index);
            if (b) b.json += event.delta.partial_json;
          }
          break;
        case "content_block_stop": {
          const b = toolUses.get(event.index);
          if (b) {
            let args: Record<string, unknown> = {};
            try {
              args = b.json ? (JSON.parse(b.json) as Record<string, unknown>) : {};
            } catch {
              /* malformed JSON — surface empty args */
            }
            yield { type: "tool_call", id: b.id, name: b.name, args };
            toolUses.delete(event.index);
          }
          break;
        }
        case "message_delta":
          if (event.delta.stop_reason !== null) {
            const stop = mapStopReason(event.delta.stop_reason);
            if (event.usage) {
              stop.usage = {
                input_tokens: event.usage.input_tokens ?? 0,
                output_tokens: event.usage.output_tokens ?? 0,
              };
            }
            yield stop;
          }
          break;
      }
    }
  }
}

function mapThinkingBudget(level: DriverRequest["thinking"]): Record<string, unknown> | undefined {
  switch (level) {
    case "off":
      return undefined;
    case "minimal":
      return { type: "enabled", budget_tokens: 1024 };
    case "low":
      return { type: "enabled", budget_tokens: 4096 };
    case "medium":
      return { type: "enabled", budget_tokens: 8192 };
    case "high":
      return { type: "enabled", budget_tokens: 16_384 };
    case "xhigh":
      return { type: "enabled", budget_tokens: 32_768 };
  }
}
