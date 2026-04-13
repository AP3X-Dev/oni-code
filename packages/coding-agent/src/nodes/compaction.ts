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
import { RemoveMessage, type Message } from "@oni.bot/core/messages";
import type { CodingAgentState } from "../state.js";
import type { LLMStreamDriver } from "../llm-driver.js";
import type { ThinkingLevel } from "../types.js";
import type { SessionStore } from "../session-store.js";
import type { HooksEngine, HookPayload } from "../hooks/index.js";
import {
  compact,
  estimateTokens,
  extractPriorSummary,
  type RestoredFileEntry,
} from "../compaction.js";
import {
  applyEscalation,
  shouldAbort,
  type EscalationLevel,
} from "../compaction-escalation.js";
import {
  selectRestoreFiles,
  buildRestoredMessages,
} from "../compaction-restore.js";

/**
 * S08 — minimal `DispatchDriver`-shaped dependency. We only need
 * `getDriver(modelName): LLMStreamDriver`. The runtime wires this to a
 * closure around the real `DispatchDriver` so we don't leak the concrete
 * class into the node layer.
 */
export interface DispatchDriverLike {
  getDriver(modelName: string): LLMStreamDriver;
}

export type CompactionNodeDeps = {
  /** Optional — when absent, the node is a no-op (test/stub path). */
  driver?: LLMStreamDriver;
  /**
   * S08 — dispatch driver for cheap-model summary resolution. When
   * `settings.compaction.summary_model` is set AND this is provided, the
   * summarizer call routes through `dispatchDriver.getDriver(summary_model)`.
   */
  dispatchDriver?: DispatchDriverLike;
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
  /**
   * S08 — used by file restoration to read the head-slice of each selected
   * file. Typically `fs.promises.readFile` wired by the runtime; tests pass
   * an in-memory shim. `null` return = missing/unreadable (emit skip event).
   */
  readFile?: (path: string) => Promise<Buffer | null>;
};

/**
 * S08 — Token-aware compaction node with escalation ladder, iterative fold,
 * role-based templates, file restoration, and extended hook/SessionStore
 * payloads. Reads `compact_reason` to distinguish threshold / overflow /
 * manual paths.
 *
 * Escalation flow (overflow only):
 *   - trigger === "overflow" bumps `compact_escalation_level` by 1.
 *   - Resulting level > 3 → abort (no LLM call) with halt_reason and event.
 *   - Level > 1 emits `compaction_escalated`; keep_recent scaled by
 *     `settings.compaction.escalation_steps[level-1]`.
 *
 * Manual trigger (OQ-8) bypasses escalation — it neither bumps the counter
 * nor applies the multiplier. Failure on manual falls through to the
 * existing abort path (no escalation ladder for user-initiated compaction).
 */
export function makeCompactionNode(deps: CompactionNodeDeps = {}): NodeFn<CodingAgentState> {
  return async (state) => {
    const writer = safeStreamWriter();
    const trigger = state.compact_reason ?? "manual";

    const emit = (event: string, payload: Record<string, unknown>): void => {
      if (deps.emitDirect) {
        deps.emitDirect(event, payload);
        return;
      }
      writer?.emit?.(event, payload);
    };

    // --------------------------------------------------- S08 escalation bookkeeping
    // Overflow triggers bump the level; threshold/manual leave it. Manual
    // bypasses escalation entirely per OQ-8.
    const currentLevel = (state.compact_escalation_level ?? 0) as EscalationLevel;
    let nextLevel: EscalationLevel;
    if (trigger === "overflow") {
      // Cast through number — `currentLevel + 1` may exceed the union (4).
      nextLevel = (currentLevel + 1) as EscalationLevel;
    } else {
      nextLevel = currentLevel;
    }

    if (shouldAbort(nextLevel as unknown as number)) {
      emit("compaction_aborted", {
        reason: "EOVERFLOW_AFTER_COMPACT",
        level: nextLevel,
        agent_id: state.agent_id,
        thread_id: deps.getThreadId?.() ?? deps.threadId ?? "",
      });
      return {
        compact_needed: false,
        compact_reason: null,
        halt_reason: "overflow_after_compact",
        halt_detail: {
          level: nextLevel,
          trigger,
        },
      } as unknown as Partial<CodingAgentState>;
    }

    if (trigger === "overflow" && nextLevel > 1) {
      const applied = applyEscalation(
        state.settings.compaction.keep_recent_tokens,
        nextLevel,
        state.settings.compaction.escalation_steps,
      );
      emit("compaction_escalated", {
        level: nextLevel,
        keep_recent_tokens_applied: applied,
        agent_id: state.agent_id,
        thread_id: deps.getThreadId?.() ?? deps.threadId ?? "",
      });
    }

    // Manual trigger: escalation is frozen at current level (OQ-8). For
    // threshold/overflow the node uses nextLevel below.
    const effectiveLevel: EscalationLevel =
      trigger === "manual" ? currentLevel : nextLevel;

    // --------------------------------------------------------- PreCompact hook
    const summaryModelName =
      state.settings.compaction.summary_model &&
      state.settings.compaction.summary_model.length > 0
        ? state.settings.compaction.summary_model
        : undefined;
    const effectiveModel =
      state.model !== "" ? state.model : (deps.modelName ?? "summarizer");
    const effectiveThinking =
      state.thinking_level !== "" ? state.thinking_level : (deps.thinkingLevel ?? "off");
    const priorSummary = extractPriorSummary(state.messages);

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
      const prePayload = buildHookPayload("PreCompact", {
        reason: trigger,
        agent_role: state.agent_role,
        escalation_level: effectiveLevel,
        summary_model_resolved: summaryModelName ?? effectiveModel,
        prior_summary_present: priorSummary !== null,
      });
      const pre = await deps.hooksEngine.run("PreCompact", prePayload);
      if (!pre.allowed) {
        const reason = pre.blockers[0]?.reason ?? "blocked_by_hook";
        emit("compaction_skipped_by_hook", {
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

    // --------------------------------------------- S08 summary-driver resolution
    const summaryDriver =
      summaryModelName && deps.dispatchDriver
        ? deps.dispatchDriver.getDriver(summaryModelName)
        : undefined;

    // --------------------------------------------- S08 iterative fold input prep
    // Drop the prior summary message so the fold template can reintroduce it
    // in the system prompt without duplication (OQ-3).
    const messagesForCompact = priorSummary !== null
      ? state.messages.slice(1)
      : [...state.messages];

    const keepRecentApplied = applyEscalation(
      state.settings.compaction.keep_recent_tokens,
      effectiveLevel,
      state.settings.compaction.escalation_steps,
    );

    const result = await compact({
      messages: messagesForCompact,
      trigger,
      settings: state.settings,
      driver: deps.driver,
      modelName: effectiveModel,
      thinkingLevel: effectiveThinking,
      agentRole: state.agent_role,
      escalationLevel: effectiveLevel,
      keepRecentApplied,
      priorSummary,
      ...(summaryDriver ? { summaryDriver, summaryModelName } : {}),
      ...(deps.customInstructions ? { customInstructions: deps.customInstructions } : {}),
    });

    // --------------------------------------------- S08 file restoration (root)
    let restoredEntries: RestoredFileEntry[] = [];
    let restoredMessages: Message[] = [];
    if (state.agent_role === "root") {
      const candidates = selectRestoreFiles(
        state.file_freshness ?? {},
        result.firstKeptIndex,
        {
          topK: state.settings.compaction.restore_files_top_k,
          perFileMaxBytes: state.settings.compaction.restore_file_max_bytes,
          bytesBudget: state.settings.compaction.restore_bytes_budget,
        },
      );
      if (candidates.length > 0) {
        const built = await buildRestoredMessages(
          candidates,
          {
            topK: state.settings.compaction.restore_files_top_k,
            perFileMaxBytes: state.settings.compaction.restore_file_max_bytes,
            bytesBudget: state.settings.compaction.restore_bytes_budget,
          },
          deps.readFile ?? (async () => null),
        );
        restoredEntries = built.entries;
        restoredMessages = built.messages;
        for (const e of built.entries) {
          emit("compaction_file_restored", {
            path: e.path,
            bytes: e.bytes,
            tool_call_id: e.tool_call_id,
            agent_id: state.agent_id,
          });
        }
        for (const s of built.skipped) {
          emit("compaction_file_restore_skipped", {
            path: s.path,
            reason: s.reason,
            agent_id: state.agent_id,
          });
        }
      }
    }

    // --------------------------------------------- S08 subagent brief
    let subagentBrief: string | null = null;
    if (state.agent_role === "subagent") {
      subagentBrief = result.brief ?? result.summary;
      emit("compaction_brief_produced", {
        agent_id: state.agent_id,
        role: "subagent",
        tokens: estimateTokens([
          {
            id: "brief",
            role: "user",
            content: subagentBrief,
          },
        ]),
        thread_id: deps.getThreadId?.() ?? deps.threadId ?? "",
      });
    }

    // --------------------------------------------- SessionStore persistence
    const summaryModelUsed = summaryModelName ?? effectiveModel;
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
              // S08 additions — no schema migration needed; payload is JSON.
              escalation_level: effectiveLevel,
              restored_files: restoredEntries.map(({ path, bytes }) => ({ path, bytes })),
              summary_model_used: summaryModelUsed,
              brief: subagentBrief,
            },
          });
        } catch {
          // Persistence is best-effort; graph turn must not fail on disk errors.
        }
      }
    }

    // Build the final messages patch: removals + summary + restored + kept-tail.
    const removals = state.messages
      .slice(0, result.firstKeptIndex + (priorSummary !== null ? 1 : 0))
      .map((m) => new RemoveMessage(m.id ?? ""));
    // `result.messages` is [summaryMessage, ...kept]. We splice the restored
    // block in between so ordering is: summary, restored files, kept tail.
    const [summaryMessage, ...keptTail] = result.messages;
    const finalMessages: unknown[] = [
      ...removals,
      ...(summaryMessage ? [summaryMessage] : []),
      ...restoredMessages,
      ...keptTail,
    ];

    const kept = estimateTokens(result.messages);
    writer?.emit?.("compaction_end", { kept_tokens: kept });

    // --------------------------------------------- PostCompact hook
    if (deps.hooksEngine) {
      const postPayload = buildHookPayload("PostCompact", {
        reason: trigger,
        summary: result.summary,
        after_tokens: kept,
        agent_role: state.agent_role,
        escalation_level: effectiveLevel,
        restored_files: restoredEntries.map(({ path, bytes, reason }) => ({ path, bytes, reason })),
        brief: subagentBrief,
      });
      try {
        await deps.hooksEngine.run("PostCompact", postPayload);
      } catch {
        /* best-effort — engine surfaces errors via hook_error events */
      }
    }

    return {
      messages: finalMessages,
      compact_needed: false,
      compact_reason: null,
      overflow_attempted: trigger === "overflow",
      compact_escalation_level: effectiveLevel,
      // S07 backlog — reset depth counter across the compaction boundary so
      // the tail history's depth matches the tail's skill-invocation state.
      skill_depth: 0,
      ...(subagentBrief !== null ? { subagent_brief: subagentBrief } : {}),
    } as unknown as Partial<CodingAgentState>;
  };
}

function resolveThreadId(): string | undefined {
  return safeRuntimeConfig()?.threadId;
}
