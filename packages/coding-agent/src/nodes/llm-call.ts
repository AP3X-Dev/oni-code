import type { NodeFn } from "@oni.bot/core";
import { emitToken, getStreamWriter } from "@oni.bot/core";
import { aiMessage, type Message } from "@oni.bot/core/messages";
import { randomUUID } from "node:crypto";
import type { CodingAgentState } from "../state.js";
import type { LLMStreamDriver, DriverEvent } from "../llm-driver.js";
import type { ThinkingLevel, ToolCall } from "../types.js";

export type LLMCallDeps = {
  driver: LLMStreamDriver;
  modelName: string;
  thinkingLevel: ThinkingLevel;
};

/**
 * Drain the driver stream into a single assistant message + pending tool
 * list. Text deltas are forwarded via emitToken(); structured tool_start /
 * text_delta / thinking_delta / overflow events flow through the stream
 * writer so print-json and RPC modes can observe them live.
 */
export function makeLLMCallNode(deps: LLMCallDeps): NodeFn<CodingAgentState> {
  return async (state) => {
    const writer = getStreamWriter();
    const aiId = randomUUID();
    let text = "";
    const pending: ToolCall[] = [];
    let overflow = false;
    let stopReason: DriverEvent & { type: "stop" } | undefined;

    const iter = deps.driver.stream({
      system: state.system_prompt,
      messages: state.messages,
      tools: state.available_tools,
      model: deps.modelName,
      thinking: deps.thinkingLevel,
    });

    writer?.emit?.("message_start", { role: "assistant" });

    for await (const event of iter) {
      switch (event.type) {
        case "text_delta":
          text += event.text;
          emitToken(event.text);
          writer?.emit?.("text_delta", { text: event.text });
          break;
        case "thinking_delta":
          writer?.emit?.("thinking_delta", { text: event.text });
          break;
        case "tool_call":
          pending.push({ id: event.id, name: event.name, args: event.args });
          writer?.emit?.("tool_start", { id: event.id, name: event.name, args: event.args });
          break;
        case "overflow":
          overflow = true;
          break;
        case "stop":
          stopReason = event;
          break;
      }
    }

    writer?.emit?.("message_end", { role: "assistant", stop_reason: stopReason?.reason ?? "end_turn" });

    const assistant: Message = aiMessage(text, { id: aiId });
    // Attach tool_calls when the model requested them.
    if (pending.length > 0) {
      (assistant as unknown as { tool_calls: unknown[] }).tool_calls = pending.map((t) => ({
        id: t.id,
        name: t.name,
        args: t.args,
      }));
    }

    const patch: Partial<CodingAgentState> = {
      messages: [assistant],
      pending_tools: pending,
      turn_index: state.turn_index + 1,
    };
    if (overflow) {
      patch.compact_needed = true;
      patch.compact_reason = "overflow";
    } else {
      // Successful stream — clear the retry flag so the NEXT overflow is
      // treated as the first-in-turn, not a retry.
      patch.overflow_attempted = false;
    }
    return patch;
  };
}
