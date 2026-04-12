import { describe, expect, it } from "vitest";
import {
  OpenAIDriver,
  type OpenAIClientLike,
  type OpenAIStreamChunk,
} from "../../src/drivers/openai.js";
import { OpenRouterDriver } from "../../src/drivers/openrouter.js";
import type { DriverEvent, DriverRequest } from "../../src/llm-driver.js";

function mockClient(chunks: OpenAIStreamChunk[]): OpenAIClientLike & { lastBody: Record<string, unknown> | null } {
  const state = { lastBody: null as Record<string, unknown> | null };
  return {
    chat: {
      completions: {
        async create(body) {
          state.lastBody = body;
          return {
            async *[Symbol.asyncIterator]() {
              for (const c of chunks) yield c;
            },
          } as AsyncIterable<OpenAIStreamChunk>;
        },
      },
    },
    get lastBody() { return state.lastBody; },
  };
}

async function collect(gen: AsyncIterable<DriverEvent>): Promise<DriverEvent[]> {
  const out: DriverEvent[] = [];
  for await (const e of gen) out.push(e);
  return out;
}

const baseReq: DriverRequest = {
  system: "sys",
  messages: [{ id: "u1", role: "user", content: "hi" }],
  tools: [],
  model: "gpt-4o",
  thinking: "off",
};

function textChunk(text: string, finish: OpenAIStreamChunk["choices"][number]["finish_reason"] = null): OpenAIStreamChunk {
  return { choices: [{ index: 0, delta: { content: text }, finish_reason: finish }] };
}

describe("OpenAIDriver — text", () => {
  it("emits text_delta for each content chunk and stop at finish", async () => {
    const client = mockClient([
      textChunk("he"),
      textChunk("llo"),
      { choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
    ]);
    const d = new OpenAIDriver(client);
    const out = await collect(d.stream(baseReq));
    expect(out.filter((e) => e.type === "text_delta").map((e) => (e as { text: string }).text).join(""))
      .toBe("hello");
    expect(out[out.length - 1]).toMatchObject({ type: "stop", reason: "end_turn" });
  });

  it("maps finish_reason: length → max_tokens, content_filter → refusal", async () => {
    const c1 = mockClient([{ choices: [{ index: 0, delta: {}, finish_reason: "length" }] }]);
    const c2 = mockClient([{ choices: [{ index: 0, delta: {}, finish_reason: "content_filter" }] }]);
    const out1 = await collect(new OpenAIDriver(c1).stream(baseReq));
    const out2 = await collect(new OpenAIDriver(c2).stream(baseReq));
    expect(out1[0]).toMatchObject({ type: "stop", reason: "max_tokens" });
    expect(out2[0]).toMatchObject({ type: "stop", reason: "refusal" });
  });

  it("forwards usage when present", async () => {
    const client = mockClient([
      { choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 11, completion_tokens: 4 } },
    ]);
    const d = new OpenAIDriver(client);
    const out = await collect(d.stream(baseReq));
    const stop = out[0] as DriverEvent & { type: "stop" };
    expect(stop.usage).toEqual({ input_tokens: 11, output_tokens: 4 });
  });
});

describe("OpenAIDriver — tool calls", () => {
  it("accumulates tool_calls chunks and flushes a tool_call event before stop", async () => {
    const client = mockClient([
      {
        choices: [
          {
            index: 0,
            delta: {
              tool_calls: [
                { index: 0, id: "t-1", type: "function", function: { name: "bash", arguments: '{"comm' } },
              ],
            },
            finish_reason: null,
          },
        ],
      },
      {
        choices: [
          {
            index: 0,
            delta: { tool_calls: [{ index: 0, function: { arguments: 'and":"ls"}' } }] },
            finish_reason: null,
          },
        ],
      },
      { choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] },
    ]);
    const d = new OpenAIDriver(client);
    const out = await collect(d.stream(baseReq));
    const call = out.find((e) => e.type === "tool_call") as DriverEvent & { type: "tool_call" };
    expect(call).toEqual({ type: "tool_call", id: "t-1", name: "bash", args: { command: "ls" } });
    const stop = out.find((e) => e.type === "stop") as DriverEvent & { type: "stop" };
    expect(stop.reason).toBe("tool_use");
  });
});

describe("OpenAIDriver — request body shape", () => {
  it("prepends system message, includes tools when given, maps tool role", async () => {
    const client = mockClient([{ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }]);
    const d = new OpenAIDriver(client);
    await collect(
      d.stream({
        ...baseReq,
        tools: [{ name: "bash", description: "run shell", parameters: { type: "object", properties: {} } }],
        messages: [
          { id: "u1", role: "user", content: "hi" },
          { id: "t1", role: "tool", content: "tool output", tool_call_id: "tc-1" },
        ],
      }),
    );
    const body = client.lastBody ?? {};
    const msgs = body.messages as Array<Record<string, unknown>>;
    expect(msgs[0]).toMatchObject({ role: "system", content: "sys" });
    expect(msgs.some((m) => m.role === "tool" && m.tool_call_id === "tc-1")).toBe(true);
    const tools = body.tools as Array<Record<string, unknown>>;
    expect(tools[0]).toMatchObject({ type: "function", function: { name: "bash" } });
  });

  it("adds reasoning_effort when thinking != off", async () => {
    const client = mockClient([{ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }]);
    await collect(new OpenAIDriver(client).stream({ ...baseReq, thinking: "medium" }));
    expect((client.lastBody ?? {}).reasoning_effort).toBe("medium");
  });
});

describe("OpenRouterDriver", () => {
  it("reuses OpenAIDriver behavior against an injected client", async () => {
    const client = mockClient([textChunk("ok", "stop")]);
    const d = new OpenRouterDriver(client);
    const out = await collect(d.stream(baseReq));
    expect((out[0] as { text?: string }).text).toBe("ok");
  });
});
