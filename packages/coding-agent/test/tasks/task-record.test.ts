import { describe, expect, it } from "vitest";
import {
  TaskValidationError,
  applyUpdate,
  diffForUpdate,
  isNoop,
  normalizeCreateArgs,
  validateTransition,
} from "../../src/tasks/task-record.js";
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

describe("S11 task-record", () => {
  it("validateTransition accepts valid transitions", () => {
    // pending → in_progress | cancelled
    expect(() => validateTransition("pending", "in_progress")).not.toThrow();
    expect(() => validateTransition("pending", "cancelled")).not.toThrow();
    // in_progress → completed | failed | cancelled | pending
    expect(() => validateTransition("in_progress", "completed")).not.toThrow();
    expect(() => validateTransition("in_progress", "failed")).not.toThrow();
    expect(() => validateTransition("in_progress", "cancelled")).not.toThrow();
    expect(() => validateTransition("in_progress", "pending")).not.toThrow();
    // Same-state transitions are also allowed (no-op handled separately).
    expect(() => validateTransition("pending", "pending")).not.toThrow();
  });

  it("validateTransition rejects terminal transitions and invalid pending→completed", () => {
    // Terminal: completed | failed | cancelled
    for (const from of ["completed", "failed", "cancelled"] as const) {
      expect(() => validateTransition(from, "pending")).toThrowError(
        /ETASK_TERMINAL/,
      );
    }
    // Invalid: pending → completed (must go through in_progress)
    expect(() => validateTransition("pending", "completed")).toThrowError(
      /ETASK_INVALID_TRANSITION/,
    );
  });

  it("isNoop detects same-status same-fields updates", () => {
    const task = makeTask();
    expect(
      isNoop(task, { task_id: "task-1", status: "pending", priority: "normal" }),
    ).toBe(true);
    expect(
      isNoop(task, { task_id: "task-1", status: "in_progress" }),
    ).toBe(false);
    expect(isNoop(task, { task_id: "task-1", title: "new title" })).toBe(false);
  });

  it("normalizeCreateArgs rejects empty title and bad priority", () => {
    expect(() => normalizeCreateArgs({ title: "" }, "agent-a", "thread-1")).toThrowError(
      TaskValidationError,
    );
    expect(() =>
      normalizeCreateArgs({ title: "   " }, "agent-a", "thread-1"),
    ).toThrowError(/ETASK_INVALID_ARG/);
    expect(() =>
      normalizeCreateArgs(
        { title: "ok", priority: "urgent" as never },
        "agent-a",
        "thread-1",
      ),
    ).toThrowError(/ETASK_INVALID_ARG/);
  });

  it("normalizeCreateArgs defaults priority to normal and defaults assignee to creator", () => {
    const out = normalizeCreateArgs({ title: "ok" }, "agent-a", "thread-1");
    expect(out.priority).toBe("normal");
    expect(out.assignee_agent_id).toBe("agent-a");
    expect(out.creator_agent_id).toBe("agent-a");
    expect(out.depends_on).toEqual([]);
    expect(out.metadata).toEqual({});
    expect(out.status).toBe("pending");
    expect(out.thread_id).toBe("thread-1");
  });

  it("applyUpdate merges fields + metadata_patch and stamps timestamps", () => {
    const task = makeTask();
    const updated = applyUpdate(task, {
      task_id: "task-1",
      status: "in_progress",
      title: "new title",
      metadata_patch: { owner: "alice" },
    });
    expect(updated.status).toBe("in_progress");
    expect(updated.title).toBe("new title");
    expect(updated.metadata).toEqual({ owner: "alice" });
    expect(updated.updated_at).not.toBe(task.updated_at);
    expect(updated.completed_at).toBeUndefined();
  });

  it("applyUpdate stamps completed_at on terminal transition", () => {
    const task = makeTask({ status: "in_progress" });
    const done = applyUpdate(task, { task_id: "task-1", status: "completed" });
    expect(done.status).toBe("completed");
    expect(done.completed_at).toBeDefined();
  });

  it("diffForUpdate returns only changed keys", () => {
    const prev = makeTask();
    const next = { ...prev, status: "in_progress" as const, title: "new" };
    const d = diffForUpdate(prev, next);
    expect(d).toEqual({ status: "in_progress", title: "new", updated_at: next.updated_at });
  });
});
