import { describe, expect, it } from "vitest";
import {
  SessionPool,
  SessionPoolBusyError,
  type PoolRuntimeLike,
  type PooledEvent,
} from "../../src/http/session-pool.js";

class FakeRuntime implements PoolRuntimeLike {
  destroyed = false;
  isInFlight = false;
  async destroy(): Promise<void> {
    this.destroyed = true;
  }
}

describe("SessionPool", () => {
  it("acquire reuses on repeat; factory runs once", async () => {
    const pool = new SessionPool<FakeRuntime>();
    let calls = 0;
    const r1 = await pool.acquire("a", async () => {
      calls++;
      return new FakeRuntime();
    });
    const r2 = await pool.acquire("a", async () => {
      calls++;
      return new FakeRuntime();
    });
    expect(r1).toBe(r2);
    expect(calls).toBe(1);
  });

  it("LRU eviction destroys oldest idle runtime on overflow", async () => {
    const pool = new SessionPool<FakeRuntime>({ capacity: 2 });
    const a = await pool.acquire("a", async () => new FakeRuntime());
    await new Promise((r) => setTimeout(r, 5));
    const b = await pool.acquire("b", async () => new FakeRuntime());
    // Touch a so b is LRU.
    pool.get("a");
    await pool.acquire("c", async () => new FakeRuntime());
    // b should be evicted.
    expect(pool.listIds().sort()).toEqual(["a", "c"]);
    expect(a.destroyed).toBe(false);
    expect(b.destroyed).toBe(true);
  });

  it("pool_busy when all entries are in-flight", async () => {
    const pool = new SessionPool<FakeRuntime>({ capacity: 1 });
    const a = await pool.acquire("a", async () => new FakeRuntime());
    a.isInFlight = true;
    await expect(
      pool.acquire("b", async () => new FakeRuntime()),
    ).rejects.toBeInstanceOf(SessionPoolBusyError);
  });

  it("emit buffers and fans out to subscribers", async () => {
    const pool = new SessionPool<FakeRuntime>({ bufferSize: 5 });
    await pool.acquire("s", async () => new FakeRuntime());
    const seen: PooledEvent[] = [];
    pool.subscribe("s", (e) => seen.push(e));
    pool.emit("s", { type: "a", n: 1 });
    pool.emit("s", { type: "b", n: 2 });
    expect(seen.map((e) => e.type)).toEqual(["a", "b"]);
    expect(pool.bufferedEvents("s").map((e) => e.type)).toEqual(["a", "b"]);
  });

  it("ring buffer caps at bufferSize", async () => {
    const pool = new SessionPool<FakeRuntime>({ bufferSize: 3 });
    await pool.acquire("s", async () => new FakeRuntime());
    for (let i = 0; i < 10; i++) pool.emit("s", { type: "e", n: i });
    expect(pool.bufferedEvents("s").map((e) => e.n)).toEqual([7, 8, 9]);
  });

  it("unsubscribe stops further delivery", async () => {
    const pool = new SessionPool<FakeRuntime>();
    await pool.acquire("s", async () => new FakeRuntime());
    const seen: string[] = [];
    const off = pool.subscribe("s", (e) => seen.push(e.type));
    pool.emit("s", { type: "x" });
    off();
    pool.emit("s", { type: "y" });
    expect(seen).toEqual(["x"]);
    expect(pool.subscriberCount("s")).toBe(0);
  });

  it("close destroys all pooled runtimes", async () => {
    const pool = new SessionPool<FakeRuntime>();
    const a = await pool.acquire("a", async () => new FakeRuntime());
    const b = await pool.acquire("b", async () => new FakeRuntime());
    await pool.close();
    expect(a.destroyed).toBe(true);
    expect(b.destroyed).toBe(true);
    expect(pool.size()).toBe(0);
  });

  it("release removes a specific session only", async () => {
    const pool = new SessionPool<FakeRuntime>();
    const a = await pool.acquire("a", async () => new FakeRuntime());
    const b = await pool.acquire("b", async () => new FakeRuntime());
    expect(await pool.release("a")).toBe(true);
    expect(a.destroyed).toBe(true);
    expect(b.destroyed).toBe(false);
    expect(pool.listIds()).toEqual(["b"]);
  });
});
