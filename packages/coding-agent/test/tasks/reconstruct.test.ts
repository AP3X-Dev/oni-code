import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionStore } from "../../src/session-store.js";
import { reconstructTaskState } from "../../src/tasks/reconstruct.js";
import type { TaskRecord } from "../../src/types.js";

function makeTask(overrides: Partial<TaskRecord> = {}): TaskRecord {
  return {
    task_id: "task-1",
    title: "t1",
    status: "pending",
    priority: "normal",
    creator_agent_id: "agent-a",
    assignee_agent_id: "agent-a",
    depends_on: [],
    metadata: {},
    created_at: "2026-04-12T00:00:00.000Z",
    updated_at: "2026-04-12T00:00:00.000Z",
    thread_id: "thread-1",
    ...overrides,
  };
}

describe("S11 reconstruct", () => {
  let dir: string;
  let dbPath: string;
  let store: SessionStore;
  let threadId: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "oni-s11-reconstruct-"));
    dbPath = join(dir, "sessions.db");
    store = new SessionStore(dbPath);
    threadId = store.create({ cwd: dir, model: "mock" }).id;
  });
  afterEach(async () => {
    store.close();
    await rm(dir, { recursive: true, force: true });
  });

  it("empty store → empty map", () => {
    const map = reconstructTaskState(store, threadId);
    expect(map.size).toBe(0);
  });

  it("reconstructs create + update chain correctly", () => {
    const t1 = makeTask({ task_id: "t1", title: "one", thread_id: threadId });
    const t2 = makeTask({ task_id: "t2", title: "two", thread_id: threadId });
    const t3 = makeTask({ task_id: "t3", title: "three", thread_id: threadId });
    for (const t of [t1, t2, t3]) {
      store.appendEntry({
        thread_id: threadId,
        parent_id: store.getLeaf(threadId),
        kind: "task_create",
        payload: { ...t },
      });
    }
    // Update t1 to in_progress
    store.appendEntry({
      thread_id: threadId,
      parent_id: store.getLeaf(threadId),
      kind: "task_update",
      payload: {
        task_id: "t1",
        diff: { status: "in_progress", updated_at: "2026-04-12T00:01:00.000Z" },
        prev_status: "pending",
        next_status: "in_progress",
      },
    });
    // Update t2 to completed
    store.appendEntry({
      thread_id: threadId,
      parent_id: store.getLeaf(threadId),
      kind: "task_update",
      payload: {
        task_id: "t2",
        diff: {
          status: "completed",
          updated_at: "2026-04-12T00:02:00.000Z",
          completed_at: "2026-04-12T00:02:00.000Z",
        },
        prev_status: "pending",
        next_status: "completed",
      },
    });

    const map = reconstructTaskState(store, threadId);
    expect(map.size).toBe(3);
    expect(map.get("t1")?.status).toBe("in_progress");
    expect(map.get("t2")?.status).toBe("completed");
    expect(map.get("t2")?.completed_at).toBe("2026-04-12T00:02:00.000Z");
    expect(map.get("t3")?.status).toBe("pending");
  });

  it("skips malformed task_create payload without throwing", () => {
    // Missing title
    store.appendEntry({
      thread_id: threadId,
      parent_id: store.getLeaf(threadId),
      kind: "task_create",
      payload: { task_id: "bad1" } as Record<string, unknown>,
    });
    const good = makeTask({ task_id: "good1", thread_id: threadId });
    store.appendEntry({
      thread_id: threadId,
      parent_id: store.getLeaf(threadId),
      kind: "task_create",
      payload: { ...good },
    });
    const map = reconstructTaskState(store, threadId);
    expect(map.size).toBe(1);
    expect(map.get("good1")).toBeDefined();
    expect(map.get("bad1")).toBeUndefined();
  });

  it("update referencing unknown task_id is ignored", () => {
    store.appendEntry({
      thread_id: threadId,
      parent_id: store.getLeaf(threadId),
      kind: "task_update",
      payload: {
        task_id: "does-not-exist",
        diff: { status: "in_progress" },
      },
    });
    const map = reconstructTaskState(store, threadId);
    expect(map.size).toBe(0);
  });

  it("stamps completed_at on terminal reconstruct when diff omitted it", () => {
    const t1 = makeTask({ task_id: "t1", thread_id: threadId });
    store.appendEntry({
      thread_id: threadId,
      parent_id: store.getLeaf(threadId),
      kind: "task_create",
      payload: { ...t1 },
    });
    store.appendEntry({
      thread_id: threadId,
      parent_id: store.getLeaf(threadId),
      kind: "task_update",
      payload: {
        task_id: "t1",
        // Missing completed_at on purpose.
        diff: { status: "completed", updated_at: "2026-04-12T00:03:00.000Z" },
      },
    });
    const map = reconstructTaskState(store, threadId);
    expect(map.get("t1")?.completed_at).toBe("2026-04-12T00:03:00.000Z");
  });
});
