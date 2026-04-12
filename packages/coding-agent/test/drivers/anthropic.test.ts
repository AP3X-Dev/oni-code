import { describe, expect, it } from "vitest";
import {
  AnthropicDriver,
  type AnthropicClientLike,
  type AnthropicStreamEvent,
} from "../../src/drivers/anthropic.js";
import type { DriverEvent, DriverRequest } from "../../src/llm-driver.js";

function mockClient(events: AnthropicStreamEvent[]): AnthropicClientLike & { lastBody: Record<string, unknown> | null } {
  const state = { lastBody: null as Record<string, unknown> | null };
  return {
    messages: {
      async create(body) {
        state.lastBody = body;
        return {
          async *[Symbol.asyncIterator]() {
            for (const ev of events) yield ev;
          },
        } as AsyncIterable<AnthropicStreamEvent>;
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
  system: "you are a test bot",
  messages: [{ id: "u1", role: "user", content: "hi" }],
  tools: [],
  model: "claude-sonnet",
  thinking: "off",
};

describe("AnthropicDriver — text streaming", () => {
  it("translates text_delta chunks into DriverEvent text_delta", async () => {
    const client = mockClient([
      { type: "message_start" },
      { type: "content_block_start", index: 0, content_block: { type: "text" } },
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "hel" } },
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "lo" } },
      { type: "content_block_stop", index: 0 },
      { type: "message_delta", delta: { stop_reason: "end_turn" } },
      { type: "message_stop" },
    ]);
    const d = new AnthropicDriver(client);
    const out = await collect(d.stream(baseReq));
    expect(out.filter((e) => e.type === "text_delta").map((e) => (e as { text: string }).text).join(""))
      .toBe("hello");
    expect(out.find((e) => e.type === "stop")).toMatchObject({ type: "stop", reason: "end_turn" });
  });

  it("forwards usage counts when present", async () => {
    const client = mockClient([
      { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { input_tokens: 10, output_tokens: 5 } },
    ]);
    const d = new AnthropicDriver(client);
    const out = await collect(d.stream(baseReq));
    const stop = out.find((e) => e.type === "stop") as DriverEvent & { type: "stop" };
    expect(stop.usage).toEqual({ input_tokens: 10, output_tokens: 5 });
  });
});

describe("AnthropicDriver — tool calls", () => {
  it("accumulates input_json_delta fragments into tool_call args", async () => {
    const client = mockClient([
      { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "t-1", name: "bash" } },
      { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '{"comm' } },
      { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: 'and":"ls' } },
      { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: ' -la"}' } },
      { type: "content_block_stop", index: 0 },
      { type: "message_delta", delta: { stop_reason: "tool_use" } },
    ]);
    const d = new AnthropicDriver(client);
    const out = await collect(d.stream(baseReq));
    const call = out.find((e) => e.type === "tool_call") as DriverEvent & { type: "tool_call" };
    expect(call).toEqual({ type: "tool_call", id: "t-1", name: "bash", args: { command: "ls -la" } });
    expect(out.find((e) => e.type === "stop")).toMatchObject({ reason: "tool_use" });
  });

  it("malformed tool-input JSON yields empty args without throwing", async () => {
    const client = mockClient([
      { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "t-1", name: "bash" } },
      { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '{"oops' } },
      { type: "content_block_stop", index: 0 },
      { type: "message_delta", delta: { stop_reason: "tool_use" } },
    ]);
    const d = new AnthropicDriver(client);
    const out = await collect(d.stream(baseReq));
    const call = out.find((e) => e.type === "tool_call") as DriverEvent & { type: "tool_call" };
    expect(call.args).toEqual({});
  });
});

describe("AnthropicDriver — request body shape", () => {
  it("passes system, messages, max_tokens, and maps tool-message role", async () => {
    const client = mockClient([
      { type: "message_delta", delta: { stop_reason: "end_turn" } },
    ]);
    const d = new AnthropicDriver(client, { defaultMaxTokens: 4096 });
    await collect(
      d.stream({
        ...baseReq,
        messages: [
          { id: "u1", role: "user", content: "hi" },
          { id: "a1", role: "assistant", content: "call a tool" },
          { id: "t1", role: "tool", content: "tool result", tool_call_id: "t-abc" },
        ],
      }),
    );
    const body = client.lastBody ?? {};
    expect(body.model).toBe("claude-sonnet");
    expect(body.system).toBe("you are a test bot");
    expect(body.max_tokens).toBe(4096);
    expect(Array.isArray(body.messages)).toBe(true);
    const msgs = body.messages as Array<Record<string, unknown>>;
    // tool-role mapped to user with tool_result content block.
    const toolMsg = msgs.find((m) => Array.isArray(m.content));
    expect(toolMsg?.role).toBe("user");
    const content = (toolMsg?.content as Array<{ type: string; tool_use_id: string }>)[0];
    expect(content.type).toBe("tool_result");
    expect(content.tool_use_id).toBe("t-abc");
  });

  it("emits thinking.budget_tokens when thinking > off", async () => {
    const client = mockClient([{ type: "message_delta", delta: { stop_reason: "end_turn" } }]);
    const d = new AnthropicDriver(client);
    await collect(d.stream({ ...baseReq, thinking: "high" }));
    const body = (client.lastBody ?? {}) as { thinking?: { budget_tokens?: number } };
    expect(body.thinking?.budget_tokens).toBeGreaterThan(0);
  });

  it("omits thinking when level is 'off'", async () => {
    const client = mockClient([{ type: "message_delta", delta: { stop_reason: "end_turn" } }]);
    const d = new AnthropicDriver(client);
    await collect(d.stream({ ...baseReq, thinking: "off" }));
    const body = client.lastBody ?? {};
    expect(body.thinking).toBeUndefined();
  });
});
