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
}

interface PoolEntry<R extends PoolRuntimeLike> {
  id: string;
  runtime: R;
  buffer: PooledEvent[];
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
  private tick = 0;
  private closed = false;

  constructor(opts: SessionPoolOpts = {}) {
    this.capacity = Math.max(1, opts.capacity ?? 16);
    this.bufferSize = Math.max(1, opts.bufferSize ?? 256);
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
      buffer: [],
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
    e.buffer.push(event);
    if (e.buffer.length > this.bufferSize) {
      e.buffer.splice(0, e.buffer.length - this.bufferSize);
    }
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
    return e ? e.buffer.slice() : [];
  }

  subscriberCount(id: string): number {
    return this.entries.get(id)?.subscribers.size ?? 0;
  }

  async release(id: string): Promise<boolean> {
    const e = this.entries.get(id);
    if (!e) return false;
    this.entries.delete(id);
    e.subscribers.clear();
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
