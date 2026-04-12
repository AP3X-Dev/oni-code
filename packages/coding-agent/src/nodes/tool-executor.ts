import type { NodeFn } from "@oni.bot/core";
import { getStreamWriter, getConfig as getRuntimeConfig } from "@oni.bot/core";
import { toolMessage } from "@oni.bot/core/messages";
import type { CodingAgentState } from "../state.js";
import type { ToolHost } from "../tool-host.js";
import type { SessionStore } from "../session-store.js";
import type { makeTimer } from "../timing.js";
import type { LoopDetector } from "../loop-detector.js";

export type ToolExecutorDeps = {
  toolHost: ToolHost;
  signal?: AbortSignal;
  /** Optional — when provided, each tool result persists as a session entry. */
  sessionStore?: SessionStore;
  /** Static thread-id for single-session callers (tests; CLI one-shot). */
  threadId?: string;
  /**
   * Read the active thread-id. Called per-invocation so RPC session switches
   * (via `AgentRuntime.setThreadId`) take effect without rebuilding the
   * graph — otherwise persistence lags behind execution after a switch.
   * Takes precedence over `threadId` when both are set; falls back to
   * `getConfig().threadId` when neither is supplied.
   */
  getThreadId?: () => string | undefined;
  /** Optional per-turn timer (Item #8). Phase name: `tool:<name>`. */
  timer?: ReturnType<typeof makeTimer>;
  /**
   * S01 — optional divergence detector. When present, the executor hashes
   * the pending tool call before dispatching; a repeated hash halts the
   * turn instead of executing (halt_reason="loop_detected"). Read-only
   * tools are exempt via the detector's internal exemption list.
   */
  loopDetector?: LoopDetector;
};

function safeRuntimeThreadId(): string | undefined {
  try {
    return getRuntimeConfig()?.threadId;
  } catch {
    return undefined;
  }
}

/**
 * Pop pending_tools[0], dispatch it via the ToolHost's handler map, and
 * append a toolMessage with the result. Emits tool_start/tool_end structured
 * events on the stream writer. The handler is trusted to never throw (tool
 * error contract, PRP §4); anything it does throw becomes a structured
 * error message.
 */
export function makeToolExecutorNode(deps: ToolExecutorDeps): NodeFn<CodingAgentState> {
  return async (state) => {
    const [head, ...rest] = state.pending_tools;
    if (!head) return {};

    // S01 — divergence check runs BEFORE dispatch so a repeated destructive
    // tool is never executed (auto-rollback is S02). Read-only tools are
    // exempt inside the detector; we never need a second check here.
    if (deps.loopDetector) {
      const obs = deps.loopDetector.observe(head.name, head.args);
      if (obs.repeated) {
        return {
          halt_reason: "loop_detected",
          halt_detail: { tool: head.name, hash: obs.hash },
          aborted: true,
          pending_tools: [],
        };
      }
    }

    const stopTimer = deps.timer?.start(`tool:${head.name}`);
    const writer = getStreamWriter();
    const handler = deps.toolHost.getHandler(head.name);
    writer?.emit?.("tool_start", { id: head.id, name: head.name, args: head.args });

    let resultContent: string;
    let isError = false;
    if (!handler) {
      resultContent = JSON.stringify({ error: `tool not found: ${head.name}`, error_code: "ETOOL_NOT_FOUND" });
      isError = true;
    } else {
      try {
        const out = await handler(head.args, state as unknown as Record<string, unknown>);
        resultContent = out.success ? out.output : JSON.stringify({ error: out.error ?? "tool error" });
        isError = !out.success;
      } catch (e) {
        resultContent = JSON.stringify({ error: (e as Error).message ?? String(e), error_code: "ETOOL_THROW" });
        isError = true;
      }
    }

    writer?.emit?.("tool_end", { id: head.id, name: head.name, is_error: isError, result: resultContent });

    // Persist the tool result as a session entry — parent is the current leaf
    // (the assistant message that requested the tool). Best-effort.
    if (deps.sessionStore) {
      const threadId = deps.getThreadId?.() ?? deps.threadId ?? safeRuntimeThreadId();
      if (threadId) {
        try {
          deps.sessionStore.appendEntry({
            thread_id: threadId,
            parent_id: deps.sessionStore.getLeaf(threadId),
            kind: "message",
            payload: {
              role: "tool",
              content: resultContent,
              tool_call_id: head.id,
              tool_name: head.name,
              is_error: isError,
            },
          });
        } catch {
          /* best-effort */
        }
      }
    }

    stopTimer?.();
    return {
      messages: [toolMessage(resultContent, head.id)],
      pending_tools: rest,
    };
  };
}
