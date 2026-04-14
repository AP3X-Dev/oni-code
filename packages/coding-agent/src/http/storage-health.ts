/**
 * Storage health signal.
 *
 * Durability writes (SessionStore entries, queue snapshots, permission
 * audit) are intentionally swallowed at the turn loop so a transient
 * disk error does not break an in-flight turn. That's correct for the
 * turn but hides divergence between runtime state and durable state.
 *
 * `StorageHealth` is the observability counterpart: every swallow also
 * records a failure here. Subscribers (the HTTP server in particular)
 * fan the resulting `storage_degraded` / `storage_recovered` events out
 * to clients so callers can reason about replay / resume correctness.
 *
 * Debounce semantics:
 *   - First failure on a given `source` emits immediately.
 *   - Subsequent failures on the same source within `debounce_ms` are
 *     suppressed (one event is enough to signal "not healthy").
 *   - A `record_recovery` for a previously-failed source emits once and
 *     clears the debounce window.
 *
 * Sources are free-form strings (stable identifiers like
 * `session_store.append_entry`, `session_store.queue_snapshot`,
 * `session_store.permission_audit`) so subscribers can discriminate
 * which subsystem is misbehaving.
 */

import type {
  StorageDegradedEvent,
  StorageRecoveredEvent,
} from "./events.js";

export type StorageHealthEvent = StorageDegradedEvent | StorageRecoveredEvent;

export interface StorageHealthContext {
  /**
   * Session this failure is scoped to. When set, the HTTP fan-out routes
   * the event to that session's SSE/WS subscribers only. Omit for
   * non-session-scoped failures (e.g. a boot-time write); those will be
   * broadcast with `agent_id` stripped.
   */
  session_id?: string;
  /**
   * Agent id inside the session. Only flows to subscribers when
   * `session_id` is also set; broadcast events strip it.
   */
  agent_id?: string;
}

export interface StorageHealth {
  record_failure(source: string, error: Error, context?: StorageHealthContext): void;
  record_recovery(source: string, context?: StorageHealthContext): void;
  subscribe(cb: (e: StorageHealthEvent) => void): () => void;
}

interface SourceState {
  lastEmittedAt: number;
  degraded: boolean;
}

export interface StorageHealthOpts {
  /** Debounce window per source, ms. Default 10_000. */
  debounceMs?: number;
}

export class DefaultStorageHealth implements StorageHealth {
  private readonly subscribers = new Set<(e: StorageHealthEvent) => void>();
  private readonly state = new Map<string, SourceState>();
  private readonly debounceMs: number;

  constructor(opts: StorageHealthOpts = {}) {
    this.debounceMs = opts.debounceMs ?? 10_000;
  }

  record_failure(source: string, error: Error, context: StorageHealthContext = {}): void {
    const now = Date.now();
    const s = this.state.get(source);
    if (s && s.degraded && now - s.lastEmittedAt < this.debounceMs) return;
    this.state.set(source, { lastEmittedAt: now, degraded: true });
    const event: StorageHealthEvent = {
      type: "storage_degraded",
      source,
      error_message: error.message,
      at: now,
      ...(context.session_id !== undefined ? { session_id: context.session_id } : {}),
      ...(context.agent_id !== undefined ? { agent_id: context.agent_id } : {}),
    };
    this.emit(event);
  }

  record_recovery(source: string, context: StorageHealthContext = {}): void {
    const s = this.state.get(source);
    if (!s || !s.degraded) return;
    const now = Date.now();
    this.state.set(source, { lastEmittedAt: now, degraded: false });
    const event: StorageHealthEvent = {
      type: "storage_recovered",
      source,
      at: now,
      ...(context.session_id !== undefined ? { session_id: context.session_id } : {}),
      ...(context.agent_id !== undefined ? { agent_id: context.agent_id } : {}),
    };
    this.emit(event);
  }

  subscribe(cb: (e: StorageHealthEvent) => void): () => void {
    this.subscribers.add(cb);
    return () => { this.subscribers.delete(cb); };
  }

  private emit(event: StorageHealthEvent): void {
    for (const cb of this.subscribers) {
      try { cb(event); } catch { /* one bad sub must not poison the rest */ }
    }
  }
}

/**
 * Sentinel for call sites that want to call `record_failure` / `record_recovery`
 * without caring whether anything is subscribed. Uses no memory per-source
 * and never emits.
 */
export const NO_OP_STORAGE_HEALTH: StorageHealth = {
  record_failure(): void {},
  record_recovery(): void {},
  subscribe(): () => void { return () => {}; },
};
