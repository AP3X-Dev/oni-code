import type { NodeFn } from "@oni.bot/core";
import { emitToken, getStreamWriter, getConfig as getRuntimeConfig } from "@oni.bot/core";
import { aiMessage, type Message } from "@oni.bot/core/messages";
import { randomUUID } from "node:crypto";
import type { CodingAgentState } from "../state.js";
import type { LLMStreamDriver, DriverEvent } from "../llm-driver.js";
import type { SessionStore } from "../session-store.js";
import type { makeTimer } from "../timing.js";
import type { ThinkingLevel, ToolCall } from "../types.js";

export type LLMCallDeps = {
  driver: LLMStreamDriver;
  modelName: string;
  thinkingLevel: ThinkingLevel;
  /** Optional — when provided, each assistant message persists as a session entry. */
  sessionStore?: SessionStore;
  /** Optional thread-id override. When omitted, getConfig().threadId is used. */
  threadId?: string;
  /**
   * Per-turn signal ref. The runtime writes a fresh `AbortSignal` into
   * `signalRef.signal` at the start of each turn; this node reads it at
   * stream setup so `runtime.abort()` cancels the upstream driver call
   * (Item #4c).
   */
  signalRef?: { signal: AbortSignal | undefined };
  /** Optional per-turn timer (Item #8). */
  timer?: ReturnType<typeof makeTimer>;
};

function safeRuntimeThreadId(): string | undefined {
  try {
    return getRuntimeConfig()?.threadId;
  } catch {
    return undefined;
  }
}

/**
 * Drain the driver stream into a single assistant message + pending tool
 * list. Text deltas are forwarded via emitToken(); structured tool_start /
 * text_delta / thinking_delta / overflow events flow through the stream
 * writer so print-json and RPC modes can observe them live.
 */
export function makeLLMCallNode(deps: LLMCallDeps): NodeFn<CodingAgentState> {
  return async (state) => {
    const stopTimer = deps.timer?.start("llm_call");
    const writer = getStreamWriter();
    const aiId = randomUUID();
    let text = "";
    const pending: ToolCall[] = [];
    let overflow = false;
    let stopReason: DriverEvent & { type: "stop" } | undefined;

    // State-first: the runtime injects state.model/state.thinking_level per
    // turn so RPC `set_model` / `set_thinking_level` commands take effect
    // without recompiling the graph (Item #3). Fall back to compile-time
    // deps when the runtime didn't inject (CLI one-shot, tests).
    const effectiveModel = state.model !== "" ? state.model : deps.modelName;
    const effectiveThinking =
      state.thinking_level !== "" ? state.thinking_level : deps.thinkingLevel;

    const signal = deps.signalRef?.signal;
    const iter = deps.driver.stream({
      system: state.system_prompt,
      messages: state.messages,
      tools: state.available_tools,
      model: effectiveModel,
      thinking: effectiveThinking,
      ...(signal !== undefined ? { signal } : {}),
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

    // Persist an assistant message entry to the session tree. Best-effort:
    // storage failures must not fail the turn. `parent_id` is the current
    // leaf, which is the user entry appended by the runtime before stream().
    if (deps.sessionStore) {
      const threadId = deps.threadId ?? safeRuntimeThreadId();
      if (threadId) {
        try {
          deps.sessionStore.appendEntry({
            thread_id: threadId,
            parent_id: deps.sessionStore.getLeaf(threadId),
            kind: "message",
            payload: {
              role: "assistant",
              content: text,
              ...(pending.length > 0
                ? { tool_calls: pending.map((t) => ({ id: t.id, name: t.name, args: t.args })) }
                : {}),
            },
          });
        } catch {
          /* best-effort */
        }
      }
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
    stopTimer?.();
    return patch;
  };
}
