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
   * Resolves when the subagent reaches a terminal state (completed / failed /
   * aborted). Stays `undefined` until resolved — the spawn module replaces
   * this with a real Promise on first wait request. Filled by the runtime
   * surface (T6m) when sync-mode spawns block on terminal transitions.
   */
  terminalPromise?: Promise<void>;
  /** Called by spawn.ts to mark the subagent terminal and fire cleanup. */
  markTerminal: (status: "completed" | "failed" | "aborted", halt_reason?: string, summary?: string) => Promise<void>;
};
