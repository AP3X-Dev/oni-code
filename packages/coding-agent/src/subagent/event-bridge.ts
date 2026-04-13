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
 * S12-extended — grandparent dual-emit is achieved via the bridge chain
 * that naturally forms when a subagent spawns a sub-subagent: the sub-sub's
 * bridge.parentEmit is the sub's deps.emit, which IS the sub's own
 * bridge.subagentEmit. Each bridge PREPENDS its subagent_id to the event's
 * `lineage_path` and forwards upward. The true root (the parent runtime's
 * own emit) receives exactly one copy per original event with the full
 * lineage. No explicit per-ancestor fan-out is required.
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
  /**
   * S12-extended — observer invoked on every event BEFORE bubbling. Used by
   * `SubagentHandleRuntime` to flush `turnEndWaiters` when a subagent's
   * turn_end crosses the bridge (SendMessage `wait: true` support).
   */
  onEvent?: (event: RpcEvent) => void;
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
    // S12-extended — detect pass-through from a descendant bridge via the
    // internal `_bridged: true` sentinel (set below). Subagents cannot spoof
    // this field because their own runtime does not emit with `_bridged` set;
    // only our own subagentEmit sets it when forwarding upward.
    const alreadyBridged = (event as Record<string, unknown>)._bridged === true;
    const incomingSubId = alreadyBridged
      ? ((event as Record<string, unknown>).subagent_id as string | undefined)
      : undefined;
    const incomingThreadId = alreadyBridged
      ? ((event as Record<string, unknown>).subagent_thread_id as string | undefined)
      : undefined;
    const incomingPath = alreadyBridged && Array.isArray((event as Record<string, unknown>).lineage_path)
      ? ((event as Record<string, unknown>).lineage_path as string[])
      : null;
    // S12-extended — onEvent fires only for events ORIGINATED by this
    // bridge's subagent (pass-through from descendants does not count).
    // Runs regardless of detach so waiters still see the subagent's final
    // turn_end / terminal transitions after the bridge has been detached.
    if (!alreadyBridged) {
      try {
        opts.onEvent?.(event);
      } catch {
        /* best-effort */
      }
    }
    if (detached) return;

    let tagged: RpcEvent;
    if (alreadyBridged) {
      // Pass-through: preserve descendant's subagent_id + thread_id, but
      // PREPEND our id onto lineage_path so ancestors see the full chain.
      tagged = {
        ...event,
        subagent_id: incomingSubId,
        subagent_thread_id: incomingThreadId,
        lineage_path: [opts.subagent_id, ...(incomingPath ?? (incomingSubId ? [incomingSubId] : []))],
        _bridged: true,
      };
    } else {
      // Direct emit from our own subagent. Tag with our ids and seed
      // lineage_path with just us. Object-spread order: subagent's event
      // first, then our tags OVERRIDE — so an untrusted `subagent_id`
      // field in the subagent's own event cannot spoof a different id.
      tagged = {
        ...event,
        subagent_id: opts.subagent_id,
        subagent_thread_id: opts.subagent_thread_id,
        lineage_path: [opts.subagent_id],
        _bridged: true,
      };
    }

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
