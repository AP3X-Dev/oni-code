/**
 * S12-minimal — subagent event bridge. Wraps a subagent's emit callback so
 * every event it produces is re-emitted on the parent runtime's emit, with
 * `{subagent_id, subagent_thread_id}` appended.
 *
 * Contract:
 *   1. `createSubagentEmitter(bridge)` returns an emit callback suitable for
 *      passing to the subagent's `AgentRuntime` as its `deps.emit`.
 *   2. Every event routed through the callback also fires on
 *      `bridge.parentEmit` with the tags appended (existing same-named
 *      fields from the subagent win on conflict; `subagent_id` /
 *      `subagent_thread_id` are always the bridge's ids so accidental
 *      name collisions from the subagent can't spoof them).
 *   3. `bridge.detach()` disables further bubbling. The subagent's own
 *      listeners (SessionStore, etc.) keep working — only the parent-side
 *      tee stops. Idempotent.
 *
 * Grandparent dual-emit is explicitly NOT implemented in S12-minimal —
 * event tagging only carries the DIRECT parent's subagent_id. S12-extended
 * adds the lineage walk that re-emits on every ancestor.
 */

import type { RpcEvent } from "../modes/rpc.js";

export type SubagentEventBridge = {
  subagent_id: string;
  subagent_thread_id: string;
  /** The parent runtime's emit callback — receives the tagged event. */
  parentEmit: (event: RpcEvent) => void;
  /** Detach: subsequent emits will NOT bubble. Idempotent. */
  detach: () => void;
  /** True once `detach()` has fired. Read-only from outside. */
  readonly detached: boolean;
};

export type CreateBridgeOpts = {
  subagent_id: string;
  subagent_thread_id: string;
  parentEmit: (event: RpcEvent) => void;
  /**
   * Optional sink — when provided, every local event (pre-tagging) is also
   * forwarded here. Used by tests and callers that want a copy of the raw
   * subagent stream. The subagent's own SessionStore / downstream
   * consumers still work via the subagent runtime's emit path — this sink
   * exists purely for observability in tests.
   */
  localSink?: (event: RpcEvent) => void;
};

export function createEventBridge(opts: CreateBridgeOpts): SubagentEventBridge & {
  /** The emit callback to pass as the subagent runtime's `deps.emit`. */
  subagentEmit: (event: RpcEvent) => void;
} {
  let detached = false;
  const parentEmit = opts.parentEmit;

  const subagentEmit = (event: RpcEvent): void => {
    // Always forward to the local sink first so test observers see everything
    // even after detach (they observe what the subagent PRODUCED, not what
    // was bubbled).
    try {
      opts.localSink?.(event);
    } catch {
      /* best-effort — localSink failures must not block the emit chain */
    }
    if (detached) return;
    // Tag the event. Object-spread order: subagent's event first, then our
    // tags OVERRIDE — so `subagent_id` emitted by the subagent itself can't
    // spoof a different subagent's bubble.
    const tagged: RpcEvent = {
      ...event,
      subagent_id: opts.subagent_id,
      subagent_thread_id: opts.subagent_thread_id,
    };
    try {
      parentEmit(tagged);
    } catch {
      /* best-effort — parent emit failures must not fail the subagent's turn */
    }
  };

  const bridge = {
    subagent_id: opts.subagent_id,
    subagent_thread_id: opts.subagent_thread_id,
    parentEmit,
    detach(): void {
      detached = true;
    },
    get detached(): boolean {
      return detached;
    },
    subagentEmit,
  };
  return bridge;
}
