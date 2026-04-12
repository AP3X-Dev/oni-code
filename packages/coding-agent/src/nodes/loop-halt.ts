import type { NodeFn } from "@oni.bot/core";
import { getStreamWriter, getConfig as getRuntimeConfig } from "@oni.bot/core";
import type { CodingAgentState } from "../state.js";
import type { SessionStore } from "../session-store.js";

/**
 * Loop-halt node (S01). Reached when `halt_reason` is non-null — either the
 * llm-call's turn-cap check fired, or tool-executor's divergence observer
 * tripped. Emits a structured `turn_halted` stream event, persists a `halt`
 * kind session entry (best-effort), and sets `aborted=true` so the graph
 * router sends the turn to END.
 *
 * Thin-node, thick-behavior: this node does not call back into the driver,
 * the tool host, or the detector. Everything it needs is in state.
 */
export type LoopHaltDeps = {
  /** Optional — when provided + thread id resolves, persists a `halt` entry. */
  sessionStore?: SessionStore;
  /** Static thread-id for single-session callers (tests; CLI one-shot). */
  threadId?: string;
  /** Live reader for the active thread-id. Takes precedence over `threadId`. */
  getThreadId?: () => string | undefined;
};

function safeRuntimeThreadId(): string | undefined {
  try {
    return getRuntimeConfig()?.threadId;
  } catch {
    return undefined;
  }
}

export function makeLoopHaltNode(deps: LoopHaltDeps): NodeFn<CodingAgentState> {
  return async (state) => {
    const writer = getStreamWriter();
    const reason = state.halt_reason ?? "turn_cap";
    const detail = state.halt_detail ?? {};
    const agentId = state.agent_id;
    const agentRole = state.agent_role;
    const turnIndex = state.turn_count;

    writer?.emit?.("turn_halted", {
      agent_id: agentId,
      agent_role: agentRole,
      reason,
      detail,
      turn_index: turnIndex,
    });

    if (deps.sessionStore) {
      const threadId = deps.getThreadId?.() ?? deps.threadId ?? safeRuntimeThreadId();
      if (threadId) {
        try {
          deps.sessionStore.appendEntry({
            thread_id: threadId,
            parent_id: deps.sessionStore.getLeaf(threadId),
            kind: "halt",
            payload: {
              agent_id: agentId,
              agent_role: agentRole,
              reason,
              detail,
              turn_index: turnIndex,
            },
          });
        } catch {
          /* best-effort — storage failures must not hide the halt */
        }
      }
    }

    return { aborted: true };
  };
}
