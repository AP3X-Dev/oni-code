/**
 * S12-minimal — SubagentHandle wrapper. One per spawned subagent. Owned by
 * the parent AgentRuntime's `_subagents` map; also reconstructable from
 * SessionStore on crash-resume (S12b).
 *
 * Holds (a) the subagent's handle metadata (status, lineage, halt reason,
 * etc.), (b) its underlying AgentRuntime so the parent can drive abort and
 * await terminal transitions, and (c) the cleanup callbacks installed at
 * spawn time (event bridge detach, runtime destroy).
 */

import type { AgentRuntime } from "../runtime.js";
import type { SubagentHandle as SubagentHandleMeta } from "../types.js";

export type SubagentHandleRuntime = {
  /** Metadata returned on `list_subagents` / `get_subagent`. Mutable. */
  meta: SubagentHandleMeta;
  /** The subagent's AgentRuntime — parent drives abort / destroy through it. */
  runtime: AgentRuntime;
  /** Detach callbacks registered at spawn time (event bridge, etc.). */
  cleanup: Array<() => void | Promise<void>>;
  /**
   * Resolves to the terminal outcome when the subagent reaches a terminal
   * state (completed / failed / aborted). Sync-mode spawns block on this.
   */
  terminalPromise?: Promise<{
    status: "completed" | "failed" | "aborted";
    halt_reason?: string;
    summary?: string;
  }>;
  /** Called by spawn.ts to mark the subagent terminal and fire cleanup. */
  markTerminal: (status: "completed" | "failed" | "aborted", halt_reason?: string, summary?: string) => Promise<void>;
  /**
   * S12-extended — one-shot waiters fired on the next `turn_end` observed
   * on the subagent's event stream. Used by `SendMessage({wait: true})` so
   * the parent can block until the subagent consumes the injected message.
   */
  turnEndWaiters: Array<() => void>;
};
