import type { NodeFn } from "@oni.bot/core";
import { getStreamWriter, getConfig as getRuntimeConfig } from "@oni.bot/core";

/**
 * `getStreamWriter()` / `getConfig()` throw when called outside a graph run
 * (e.g. in unit tests that invoke the node function directly). These wrappers
 * silently return undefined so test harnesses don't need to mock the Pregel
 * async-local-storage context.
 */
function safeStreamWriter(): ReturnType<typeof getStreamWriter> | undefined {
  try {
    return getStreamWriter();
  } catch {
    return undefined;
  }
}

function safeRuntimeConfig(): ReturnType<typeof getRuntimeConfig> | undefined {
  try {
    return getRuntimeConfig();
  } catch {
    return undefined;
  }
}
import { RemoveMessage } from "@oni.bot/core/messages";
import type { CodingAgentState } from "../state.js";
import type { LLMStreamDriver } from "../llm-driver.js";
import type { ThinkingLevel } from "../types.js";
import type { SessionStore } from "../session-store.js";
import type { HooksEngine, HookPayload } from "../hooks/index.js";
import { compact, estimateTokens } from "../compaction.js";

export type CompactionNodeDeps = {
  /** Optional — when absent, the node is a no-op (test/stub path). */
  driver?: LLMStreamDriver;
  modelName?: string;
  thinkingLevel?: ThinkingLevel;
  /** Optional custom instructions (e.g. from `/compact <custom text>`). */
  customInstructions?: string;
  /** Optional SessionStore for CompactionEntry persistence (G13a). */
  sessionStore?: SessionStore;
  /** Static thread-id for single-session callers (tests; CLI one-shot). */
  threadId?: string;
  /**
   * Read the active thread-id per invocation. Mirrors llm-call / tool-executor
   * for session-switch safety — compaction entries must land on the current
   * thread, not the one the graph was compiled with. Takes precedence over
   * `threadId` when both are supplied.
   */
  getThreadId?: () => string | undefined;
  /**
   * S06 — hooks engine. When present, the node fires:
   *   - PreCompact before summarization; a veto skips compaction and emits
   *     `compaction_skipped_by_hook` (state unchanged).
   *   - PostCompact after a successful summarization (observation only).
   */
  hooksEngine?: HooksEngine;
  /**
   * S06 — direct event emitter for `compaction_skipped_by_hook`. Falls back
   * to the stream writer when absent.
   */
  emitDirect?: (event: string, payload: Record<string, unknown>) => void;
  /** Fallback cwd for hook payload building. */
  defaultCwd?: string;
};

/**
 * Token-aware compaction node. Reads `compact_reason` to distinguish
 * threshold/overflow/manual paths. Always resets compact_needed on exit so
 * the graph can continue.
 *
 * G13a additions:
 *   - Second consecutive overflow-compaction within the same turn aborts the
 *     graph (prevents infinite overflow loops).
 *   - Persists a `compaction` SessionEntry when a SessionStore is configured.
 */
export function makeCompactionNode(deps: CompactionNodeDeps = {}): NodeFn<CodingAgentState> {
  return async (state) => {
    const writer = safeStreamWriter();
    const trigger = state.compact_reason ?? "manual";

    // Overflow retry budget — if this is a second overflow in a row, abort.
    if (trigger === "overflow" && state.overflow_attempted) {
      writer?.emit?.("compaction_end", { kept_tokens: 0, error: "EOVERFLOW_AFTER_COMPACT" });
      return {
        compact_needed: false,
        compact_reason: null,
        aborted: true,
      };
    }

    // ------------------------------------------------------- S06 PreCompact
    // Runs BEFORE the summarization call. A veto skips compaction; callers
    // see a `compaction_skipped_by_hook` event + state unchanged beyond the
    // flag reset (compact_needed → false, compact_reason → null) so the
    // graph continues through llm_call instead of looping.
    const buildHookPayload = (
      event: HookPayload["event"],
      extra: Record<string, unknown> = {},
    ): HookPayload => ({
      event,
      agent_id: state.agent_id,
      agent_role: state.agent_role,
      parent_agent_id: state.parent_agent_id,
      session_id: deps.getThreadId?.() ?? deps.threadId ?? "",
      turn_index: state.turn_count,
      cwd: deps.defaultCwd ?? process.cwd(),
      timestamp: Date.now(),
      ...extra,
    });

    if (deps.hooksEngine) {
      const prePayload = buildHookPayload("PreCompact", { reason: trigger });
      const pre = await deps.hooksEngine.run("PreCompact", prePayload);
      if (!pre.allowed) {
        const reason = pre.blockers[0]?.reason ?? "blocked_by_hook";
        const directEmit =
          deps.emitDirect ??
          ((e: string, p: Record<string, unknown>) => writer?.emit?.(e, p));
        directEmit("compaction_skipped_by_hook", {
          agent_id: state.agent_id,
          reason,
          trigger,
        });
        return { compact_needed: false, compact_reason: null };
      }
    }

    writer?.emit?.("compaction_start", { reason: trigger });

    // If no driver is configured (test stub), fall back to no-op behavior.
    if (!deps.driver) {
      return { compact_needed: false, compact_reason: null };
    }

    // Prefer state-level model/thinking (injected per-turn by the runtime so
    // RPC set_model takes effect without recompiling — Item #3). Fallback
    // to compile-time deps preserves existing test paths.
    const effectiveModel =
      state.model !== "" ? state.model : (deps.modelName ?? "summarizer");
    const effectiveThinking =
      state.thinking_level !== "" ? state.thinking_level : (deps.thinkingLevel ?? "off");

    const result = await compact({
      messages: [...state.messages],
      trigger,
      settings: state.settings,
      driver: deps.driver,
      modelName: effectiveModel,
      thinkingLevel: effectiveThinking,
      agentRole: state.agent_role,
      escalationLevel: 0,
      keepRecentApplied: state.settings.compaction.keep_recent_tokens,
      priorSummary: null,
      ...(deps.customInstructions ? { customInstructions: deps.customInstructions } : {}),
    });

    // Persist a CompactionEntry to the session tree when a store is wired.
    // Parent is the current leaf — a compaction is a child of the last
    // pre-compaction entry, NOT a root (fixed in Item #2).
    if (deps.sessionStore) {
      const threadId = deps.getThreadId?.() ?? deps.threadId ?? resolveThreadId();
      if (threadId) {
        try {
          deps.sessionStore.appendEntry({
            thread_id: threadId,
            parent_id: deps.sessionStore.getLeaf(threadId),
            kind: "compaction",
            payload: {
              trigger: result.trigger,
              summary: result.summary,
              first_kept_index: result.firstKeptIndex,
              from_hook: result.fromHook,
            },
          });
        } catch {
          // Persistence is best-effort; graph turn must not fail on disk errors.
        }
      }
    }

    // Build the patch: remove the pre-cut messages, append the summary + kept tail.
    // messagesChannel understands RemoveMessage to drop by id.
    const removals = state.messages
      .slice(0, result.firstKeptIndex)
      .map((m) => new RemoveMessage(m.id ?? ""));
    const kept = estimateTokens(result.messages);

    writer?.emit?.("compaction_end", { kept_tokens: kept });

    // ------------------------------------------------------ S06 PostCompact
    // Observational — runs after a successful summarization. Any veto is
    // logged by the engine but ignored (compaction already ran).
    if (deps.hooksEngine) {
      const postPayload = buildHookPayload("PostCompact", {
        reason: trigger,
        summary: result.summary,
        after_tokens: kept,
      });
      try {
        await deps.hooksEngine.run("PostCompact", postPayload);
      } catch {
        /* best-effort — engine surfaces errors via hook_error events */
      }
    }

    // messagesChannel() accepts MessageUpdate in updates; cast through Partial at the boundary.
    return {
      messages: [...removals, ...result.messages],
      compact_needed: false,
      compact_reason: null,
      overflow_attempted: trigger === "overflow",
    } as unknown as Partial<CodingAgentState>;
  };
}

function resolveThreadId(): string | undefined {
  return safeRuntimeConfig()?.threadId;
}
