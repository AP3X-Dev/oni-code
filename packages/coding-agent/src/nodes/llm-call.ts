import type { NodeFn } from "@oni.bot/core";
import { emitToken, getStreamWriter, getConfig as getRuntimeConfig } from "@oni.bot/core";
import { aiMessage, type Message } from "@oni.bot/core/messages";
import { randomUUID } from "node:crypto";
import type { CodingAgentState } from "../state.js";
import type { LLMStreamDriver, DriverEvent } from "../llm-driver.js";
import type { SessionStore } from "../session-store.js";
import type { makeTimer } from "../timing.js";
import type { ThinkingLevel, ToolCall } from "../types.js";
import type { LoopDetector } from "../loop-detector.js";
import { estimateTokens, shouldCompact } from "../compaction.js";
import type { StorageHealth } from "../http/storage-health.js";

export type LLMCallDeps = {
  driver: LLMStreamDriver;
  modelName: string;
  thinkingLevel: ThinkingLevel;
  /** Optional — when provided, each assistant message persists as a session entry. */
  sessionStore?: SessionStore;
  /** Static thread-id for single-session callers (tests; CLI one-shot). */
  threadId?: string;
  /**
   * Read the active thread-id per invocation. RPC session-switch must move
   * persistence to the new thread immediately, so this is a thunk rather
   * than a frozen value. Takes precedence over `threadId` when both are
   * supplied. Falls back to `getConfig().threadId` when neither is set.
   */
  getThreadId?: () => string | undefined;
  /**
   * Per-turn signal ref. The runtime writes a fresh `AbortSignal` into
   * `signalRef.signal` at the start of each turn; this node reads it at
   * stream setup so `runtime.abort()` cancels the upstream driver call
   * (Item #4c).
   */
  signalRef?: { signal: AbortSignal | undefined };
  /** Optional per-turn timer (Item #8). */
  timer?: ReturnType<typeof makeTimer>;
  /**
   * Live read of RPC `set_auto_compaction` — when this returns false the
   * pre-stream threshold check is skipped even if settings.compaction.enabled.
   * Without this thunk, the RPC toggle has no consumer (Item #4 v2).
   */
  getAutoCompaction?: () => boolean;
  /**
   * Returns the active model's context window in tokens, or undefined when
   * unknown (mock models, providers without metadata). Used to decide
   * threshold-based compaction. Without this, only overflow-driven compaction
   * fires (which is too late — the turn has already failed).
   */
  getContextWindow?: () => number | undefined;
  /**
   * S01 — optional divergence detector. Reset at turn-start so each llm-call
   * observes a fresh sliding window. Not owned by this node; the runtime
   * passes a shared instance through the graph deps.
   */
  loopDetector?: LoopDetector;
  /** Optional observability sink for best-effort SessionStore write failures. */
  storageHealth?: StorageHealth;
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

    // S01 — turn-cap pre-check. Resolve the role-scoped max; fall back to
    // `root` when `agent_role` is an unrecognized string. `turn_count` is
    // incremented on this successful entry too, so the halt payload reports
    // the count that just crossed the cap.
    const maxByRole = state.settings.loop?.max_turns_by_role;
    const role = state.agent_role ?? "root";
    const max =
      (maxByRole ? maxByRole[role] : undefined) ??
      maxByRole?.root ??
      Number.POSITIVE_INFINITY;
    const nextCount = state.turn_count + 1;
    if (nextCount > max) {
      stopTimer?.();
      return {
        turn_count: nextCount,
        halt_reason: "turn_cap",
        halt_detail: { max, role, agent_id: state.agent_id },
        aborted: true,
      };
    }

    // S01 — NOTE: we intentionally do NOT reset the loop detector here.
    // A single prompt-level "turn" can span many llm_call invocations (each
    // tool result triggers another llm_call). Resetting on every entry
    // would blind the detector to inner-loop divergence. The detector is
    // reset by the runtime at prompt-start and on thread rebind — those
    // are the points at which "a new agent task has begun."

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

    // Pre-stream threshold-based compaction (Item #4 v2). Gate three ways:
    //   1. user-facing `settings.compaction.enabled` (static config)
    //   2. RPC `set_auto_compaction` live toggle (defaults to true when thunk absent)
    //   3. known context window (skip when model metadata isn't available)
    // When all three align and the projected input overflows the reserve
    // window, route to `compaction` first. `overflow_attempted` is NOT set
    // here — this is a proactive, not retry-after-failure, path.
    const autoCompactionOn = deps.getAutoCompaction ? deps.getAutoCompaction() : true;
    if (state.settings.compaction.enabled && autoCompactionOn && deps.getContextWindow) {
      const windowSize = deps.getContextWindow();
      if (typeof windowSize === "number" && windowSize > 0) {
        const tokens = estimateTokens(state.messages);
        if (
          shouldCompact({
            contextTokens: tokens,
            contextWindow: windowSize,
            reserveTokens: state.settings.compaction.reserve_tokens,
          })
        ) {
          stopTimer?.();
          return {
            compact_needed: true,
            compact_reason: "threshold",
          };
        }
      }
    }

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
      const threadId = deps.getThreadId?.() ?? deps.threadId ?? safeRuntimeThreadId();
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
          deps.storageHealth?.record_recovery("session_store.assistant_message", {
            session_id: threadId,
            agent_id: state.agent_id,
          });
        } catch (err) {
          deps.storageHealth?.record_failure(
            "session_store.assistant_message",
            err as Error,
            { session_id: threadId, agent_id: state.agent_id },
          );
          /* best-effort */
        }
      }
    }

    const patch: Partial<CodingAgentState> = {
      messages: [assistant],
      pending_tools: pending,
      turn_index: state.turn_index + 1,
      // S01 — persist the incremented turn_count; clear any stale halt_reason
      // from a prior turn so the graph doesn't route to loop_halt on entry.
      turn_count: nextCount,
      halt_reason: null,
      halt_detail: null,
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
