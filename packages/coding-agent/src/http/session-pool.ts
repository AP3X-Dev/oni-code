/**
 * S20-minimal — SessionPool. Bounded `Map<session_id, PoolEntry>` with
 * LRU-on-touch eviction, per-session event buffering for SSE catch-up,
 * and broadcast to subscribers. In-flight sessions are excluded from
 * eviction to avoid destroying a runtime mid-turn.
 */

export interface PoolRuntimeLike {
  /** True while a turn is streaming (runtime.isInFlight). */
  readonly isInFlight: boolean;
  destroy(): Promise<void>;
}

import type { RuntimeEvent } from "./events.js";

/**
 * Historical name for the runtime-event shape flowing through the pool.
 * Kept as an alias so existing callers (integration tests, server,
 * SDK consumers) continue to compile. New code can import
 * `RuntimeEvent` / `KnownRuntimeEvent` directly from `./events`.
 */
export type PooledEvent = RuntimeEvent;
export type EventSubscriber = (event: PooledEvent) => void;

export type { RuntimeEvent, KnownRuntimeEvent, KnownRuntimeEventType } from "./events.js";
export { isEvent, isKnownEvent, KNOWN_EVENT_TYPES } from "./events.js";

export interface SessionPoolOpts {
  /** Maximum concurrent pooled sessions. Default 16. */
  capacity?: number;
  /** Per-session ring-buffer size. Default 256. */
  bufferSize?: number;
  /**
   * Called whenever a session is removed from the pool — explicit
   * `release()` and LRU-eviction paths both route through here. The
   * HTTP server uses this to drain SSE/WS connections attached to the
   * evicted session so clients don't stay half-alive against a
   * destroyed runtime.
   */
  onRelease?: (session_id: string) => void;
}

/**
 * Fixed-capacity ring buffer for the per-session event tail. Constant-
 * time append + overflow eviction (no `Array.splice(0, N)` copies on
 * every overflow, which was the Apr-2026 external reviewer's finding
 * #2 when pushed under high event volume). Consumer API stays in
 * chronological order via `snapshot()`.
 */
interface PoolEntry<R extends PoolRuntimeLike> {
  id: string;
  runtime: R;
  /** Backing array, fixed length = bufferSize. Unused slots stay `undefined`. */
  ring: (PooledEvent | undefined)[];
  /** Next write index in `ring`. Wraps at bufferSize. */
  ringHead: number;
  /** Filled slots, 0..bufferSize. Once full, stays at bufferSize. */
  ringCount: number;
  subscribers: Set<EventSubscriber>;
  /** Monotonic counter bumped on each touch for LRU ordering. */
  lastTouched: number;
}

export class SessionPoolBusyError extends Error {
  readonly code = "POOL_BUSY";
  constructor() {
    super("pool_busy: all sessions are in-flight");
  }
}

export class SessionPool<R extends PoolRuntimeLike> {
  private readonly entries = new Map<string, PoolEntry<R>>();
  private readonly capacity: number;
  private readonly bufferSize: number;
  private readonly onRelease?: (session_id: string) => void;
  private tick = 0;
  private closed = false;

  constructor(opts: SessionPoolOpts = {}) {
    this.capacity = Math.max(1, opts.capacity ?? 16);
    this.bufferSize = Math.max(1, opts.bufferSize ?? 256);
    this.onRelease = opts.onRelease;
  }

  /**
   * Install or replace the release callback after construction. Used
   * by `createHttpServer` which needs a reference to the pool before
   * the connection registry is built.
   */
  setOnRelease(cb: (session_id: string) => void): void {
    (this as unknown as { onRelease?: (session_id: string) => void }).onRelease = cb;
  }

  size(): number {
    return this.entries.size;
  }

  listIds(): string[] {
    return Array.from(this.entries.keys());
  }

  get(id: string): R | undefined {
    const e = this.entries.get(id);
    if (!e) return undefined;
    e.lastTouched = ++this.tick;
    return e.runtime;
  }

  async acquire(id: string, factory: () => Promise<R>): Promise<R> {
    if (this.closed) throw new Error("pool_closed");
    const existing = this.entries.get(id);
    if (existing) {
      existing.lastTouched = ++this.tick;
      return existing.runtime;
    }
    if (this.entries.size >= this.capacity) {
      const evicted = await this.evictOldestIdle();
      if (!evicted) throw new SessionPoolBusyError();
    }
    const runtime = await factory();
    const entry: PoolEntry<R> = {
      id,
      runtime,
      ring: new Array<PooledEvent | undefined>(this.bufferSize),
      ringHead: 0,
      ringCount: 0,
      subscribers: new Set(),
      lastTouched: ++this.tick,
    };
    this.entries.set(id, entry);
    return runtime;
  }

  /**
   * Record an event against a session; appends to the ring buffer + fans out
   * to active subscribers. Unknown `id` is a no-op (keeps the runtime wiring
   * simple; callers can emit before subscribers attach).
   */
  emit(id: string, event: PooledEvent): void {
    const e = this.entries.get(id);
    if (!e) return;
    // Ring-buffer append: constant time regardless of buffer state.
    // When the ring is full, the oldest slot is transparently overwritten
    // because `ringHead` has wrapped to point at it — no copy/splice needed.
    e.ring[e.ringHead] = event;
    e.ringHead = (e.ringHead + 1) % this.bufferSize;
    if (e.ringCount < this.bufferSize) e.ringCount++;
    for (const sub of e.subscribers) {
      try {
        sub(event);
      } catch {
        /* swallow — one bad subscriber must not poison the rest */
      }
    }
  }

  /**
   * Subscribe to live events. Returns a disposer. Replay of the buffered
   * tail is the caller's responsibility — use `bufferedEvents(id)` first.
   */
  subscribe(id: string, cb: EventSubscriber): () => void {
    const e = this.entries.get(id);
    if (!e) return () => {};
    e.subscribers.add(cb);
    return () => {
      e.subscribers.delete(cb);
    };
  }

  bufferedEvents(id: string): PooledEvent[] {
    const e = this.entries.get(id);
    if (!e || e.ringCount === 0) return [];
    // Walk the ring in FIFO order: oldest sits at
    // (head - count + size) % size; newest at (head - 1 + size) % size.
    const out: PooledEvent[] = new Array(e.ringCount);
    const start = (e.ringHead - e.ringCount + this.bufferSize) % this.bufferSize;
    for (let i = 0; i < e.ringCount; i++) {
      out[i] = e.ring[(start + i) % this.bufferSize] as PooledEvent;
    }
    return out;
  }

  subscriberCount(id: string): number {
    return this.entries.get(id)?.subscribers.size ?? 0;
  }

  async release(id: string): Promise<boolean> {
    const e = this.entries.get(id);
    if (!e) return false;
    this.entries.delete(id);
    e.subscribers.clear();
    // Notify BEFORE destroy so the connection registry can send the
    // server_closing frame on an intact socket. Swallow failures — a
    // bad callback must not prevent the destroy.
    try { this.onRelease?.(id); } catch { /* */ }
    await e.runtime.destroy();
    return true;
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    const ids = Array.from(this.entries.keys());
    for (const id of ids) {
      await this.release(id);
    }
  }

  // ---------------------------------------------------------------- internals

  private async evictOldestIdle(): Promise<boolean> {
    let target: PoolEntry<R> | null = null;
    for (const e of this.entries.values()) {
      if (e.runtime.isInFlight) continue;
      if (!target || e.lastTouched < target.lastTouched) target = e;
    }
    if (!target) return false;
    await this.release(target.id);
    return true;
  }
}
