import type { LLMStreamDriver, DriverRequest, DriverEvent } from "../llm-driver.js";

/**
 * Minimal chunk shape from the OpenAI `chat.completions` stream.
 */
export type OpenAIStreamChunk = {
  choices: Array<{
    index: number;
    delta: {
      role?: string;
      content?: string | null;
      tool_calls?: Array<{
        index: number;
        id?: string;
        type?: "function";
        function?: { name?: string; arguments?: string };
      }>;
    };
    finish_reason: "stop" | "length" | "tool_calls" | "content_filter" | null;
  }>;
  usage?: { prompt_tokens?: number; completion_tokens?: number };
};

export interface OpenAIClientLike {
  chat: {
    completions: {
      create(
        body: Record<string, unknown>,
        opts?: { signal?: AbortSignal },
      ): Promise<AsyncIterable<OpenAIStreamChunk>>;
    };
  };
}

function mapMessages(req: DriverRequest): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = [];
  if (req.system) out.push({ role: "system", content: req.system });
  for (const m of req.messages) {
    if (m.role === "tool") {
      out.push({
        role: "tool",
        tool_call_id: m.tool_call_id,
        content: typeof m.content === "string" ? m.content : JSON.stringify(m.content),
      });
      continue;
    }
    const entry: Record<string, unknown> = {
      role: m.role,
      content: typeof m.content === "string" ? m.content : JSON.stringify(m.content),
    };
    if (m.role === "assistant" && Array.isArray(m.tool_calls) && m.tool_calls.length > 0) {
      entry.tool_calls = m.tool_calls.map((tc) => ({
        id: tc.id,
        type: "function",
        function: { name: tc.name, arguments: JSON.stringify(tc.args ?? {}) },
      }));
    }
    out.push(entry);
  }
  return out;
}

function mapTools(req: DriverRequest): Array<Record<string, unknown>> | undefined {
  if (req.tools.length === 0) return undefined;
  return req.tools.map((t) => ({
    type: "function",
    function: {
      name: t.name,
      description: t.description,
      parameters: t.parameters,
    },
  }));
}

function mapFinish(
  fr: "stop" | "length" | "tool_calls" | "content_filter" | null,
): DriverEvent & { type: "stop" } {
  const reason =
    fr === "tool_calls"
      ? "tool_use"
      : fr === "length"
      ? "max_tokens"
      : fr === "content_filter"
      ? "refusal"
      : fr === "stop"
      ? "end_turn"
      : "end_turn";
  return { type: "stop", reason };
}

/**
 * LLMStreamDriver backed by an OpenAI-compatible chat-completions stream.
 * Accepts an injected client so tests can supply a mock; production wiring
 * instantiates `new OpenAI({ apiKey, baseURL })` — OpenRouter uses the same
 * driver with `baseURL: "https://openrouter.ai/api/v1"`.
 */
export class OpenAIDriver implements LLMStreamDriver {
  constructor(private readonly client: OpenAIClientLike) {}

  async *stream(req: DriverRequest): AsyncGenerator<DriverEvent> {
    const body: Record<string, unknown> = {
      model: req.model,
      messages: mapMessages(req),
      stream: true,
    };
    const tools = mapTools(req);
    if (tools) body.tools = tools;
    if (req.thinking !== "off") {
      // OpenAI o* models take reasoning_effort; other models ignore it harmlessly.
      body.reasoning_effort = mapReasoningEffort(req.thinking);
    }

    const iter = await this.client.chat.completions.create(
      body,
      req.signal ? { signal: req.signal } : undefined,
    );

    const toolCalls = new Map<number, { id: string; name: string; args: string }>();
    let lastUsage: OpenAIStreamChunk["usage"];

    for await (const chunk of iter) {
      if (chunk.usage) lastUsage = chunk.usage;
      const choice = chunk.choices[0];
      if (!choice) continue;
      const delta = choice.delta;
      if (typeof delta.content === "string" && delta.content.length > 0) {
        yield { type: "text_delta", text: delta.content };
      }
      if (Array.isArray(delta.tool_calls)) {
        for (const tc of delta.tool_calls) {
          const idx = tc.index;
          let b = toolCalls.get(idx);
          if (!b) {
            b = { id: tc.id ?? "", name: "", args: "" };
            toolCalls.set(idx, b);
          }
          if (tc.id) b.id = tc.id;
          if (tc.function?.name) b.name = tc.function.name;
          if (tc.function?.arguments) b.args += tc.function.arguments;
        }
      }
      if (choice.finish_reason) {
        // Flush accumulated tool_calls before the stop event.
        for (const b of toolCalls.values()) {
          let parsed: Record<string, unknown> = {};
          try {
            parsed = b.args ? (JSON.parse(b.args) as Record<string, unknown>) : {};
          } catch {
            /* malformed — surface empty */
          }
          yield { type: "tool_call", id: b.id, name: b.name, args: parsed };
        }
        toolCalls.clear();
        const stop = mapFinish(choice.finish_reason);
        if (lastUsage) {
          stop.usage = {
            input_tokens: lastUsage.prompt_tokens ?? 0,
            output_tokens: lastUsage.completion_tokens ?? 0,
          };
        }
        yield stop;
      }
    }
  }
}

function mapReasoningEffort(level: DriverRequest["thinking"]): "low" | "medium" | "high" {
  switch (level) {
    case "minimal":
    case "low":
      return "low";
    case "medium":
      return "medium";
    case "high":
    case "xhigh":
      return "high";
    default:
      return "low";
  }
}
