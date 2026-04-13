import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionStore } from "../../src/session-store.js";

/**
 * S09 T2 — SessionStore queue persistence helpers. Tests walk entries to
 * build active queue state from `queue_enqueue` minus `queue_drain`.
 */

async function tempStore(): Promise<{
  store: SessionStore;
  thread: string;
  clean: () => Promise<void>;
}> {
  const dir = await mkdtemp(join(tmpdir(), "oni-s09-qp-"));
  const store = new SessionStore(join(dir, "s.db"));
  const session = store.create({ cwd: dir, model: "mock" });
  return {
    store,
    thread: session.id,
    clean: async () => {
      store.close();
      await rm(dir, { recursive: true, force: true });
    },
  };
}

function enqueue(
  store: SessionStore,
  thread: string,
  queue: "steering" | "follow_up",
  item_id: string,
  text: string,
): void {
  store.appendEntry({
    thread_id: thread,
    parent_id: store.getLeaf(thread),
    kind: "queue_enqueue",
    payload: {
      queue,
      item_id,
      text,
      enqueued_at: Date.now(),
      agent_id: "agent-test",
    },
  });
}

function drain(
  store: SessionStore,
  thread: string,
  queue: "steering" | "follow_up",
  item_ids: string[],
): void {
  store.appendEntry({
    thread_id: thread,
    parent_id: store.getLeaf(thread),
    kind: "queue_drain",
    payload: {
      queue,
      drained_item_ids: item_ids,
      drained_at: Date.now(),
      turn_index: 1,
      agent_id: "agent-test",
    },
  });
}

describe("S09 — SessionStore.getActiveQueue", () => {
  let t: Awaited<ReturnType<typeof tempStore>>;
  beforeEach(async () => {
    t = await tempStore();
  });
  afterEach(async () => {
    await t.clean();
  });

  it("returns empty array when no queue entries exist", () => {
    expect(t.store.getActiveQueue(t.thread, "steering")).toEqual([]);
    expect(t.store.getActiveQueue(t.thread, "follow_up")).toEqual([]);
  });

  it("returns all enqueued items in order when nothing drained", () => {
    enqueue(t.store, t.thread, "steering", "s-1", "hello");
    enqueue(t.store, t.thread, "steering", "s-2", "world");
    enqueue(t.store, t.thread, "steering", "s-3", "again");
    const active = t.store.getActiveQueue(t.thread, "steering");
    expect(active.map((i) => i.id)).toEqual(["s-1", "s-2", "s-3"]);
    expect(active.map((i) => i.text)).toEqual(["hello", "world", "again"]);
  });

  it("removes drained items from active set; preserves order of remainder", () => {
    enqueue(t.store, t.thread, "steering", "s-1", "a");
    enqueue(t.store, t.thread, "steering", "s-2", "b");
    enqueue(t.store, t.thread, "steering", "s-3", "c");
    drain(t.store, t.thread, "steering", ["s-1", "s-2"]);
    const active = t.store.getActiveQueue(t.thread, "steering");
    expect(active.map((i) => i.id)).toEqual(["s-3"]);
  });

  it("returns empty when all items drained", () => {
    enqueue(t.store, t.thread, "follow_up", "f-1", "one");
    enqueue(t.store, t.thread, "follow_up", "f-2", "two");
    drain(t.store, t.thread, "follow_up", ["f-1", "f-2"]);
    expect(t.store.getActiveQueue(t.thread, "follow_up")).toEqual([]);
  });

  it("isolates steering from follow_up within the same thread", () => {
    enqueue(t.store, t.thread, "steering", "s-1", "steer");
    enqueue(t.store, t.thread, "follow_up", "f-1", "follow");
    drain(t.store, t.thread, "steering", ["s-1"]);
    expect(t.store.getActiveQueue(t.thread, "steering")).toEqual([]);
    const fu = t.store.getActiveQueue(t.thread, "follow_up");
    expect(fu.map((i) => i.id)).toEqual(["f-1"]);
  });

  it("isolates queues across threads", async () => {
    const other = t.store.create({ cwd: "/o", model: "mock" });
    enqueue(t.store, t.thread, "steering", "s-1", "a");
    enqueue(t.store, other.id, "steering", "s-1", "b"); // same id allowed on different thread
    drain(t.store, t.thread, "steering", ["s-1"]);
    expect(t.store.getActiveQueue(t.thread, "steering")).toEqual([]);
    const otherActive = t.store.getActiveQueue(other.id, "steering");
    expect(otherActive.map((i) => i.text)).toEqual(["b"]);
  });
});

describe("S09 — SessionStore.listThreadIds", () => {
  it("returns all known thread ids", async () => {
    const t = await tempStore();
    try {
      const a = t.thread;
      const b = t.store.create({ cwd: "/b", model: "m" }).id;
      const ids = t.store.listThreadIds();
      expect(ids).toContain(a);
      expect(ids).toContain(b);
    } finally {
      await t.clean();
    }
  });
});
