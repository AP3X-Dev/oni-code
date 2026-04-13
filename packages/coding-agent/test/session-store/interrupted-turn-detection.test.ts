import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionStore } from "../../src/session-store.js";

/**
 * S09 T4 — `detectInterruptedTurns` algorithm.
 *
 * A turn is bounded by the most recent `custom {type:"turn_start"}` entry.
 * Terminated when a subsequent `custom {type:"turn_end"}` or `halt` entry
 * exists. Orphan = tool_use block whose tool_use_id never appears as a
 * tool_result in the same turn.
 */

async function tempStore(): Promise<{
  store: SessionStore;
  thread: string;
  clean: () => Promise<void>;
}> {
  const dir = await mkdtemp(join(tmpdir(), "oni-s09-det-"));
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

function turnStart(store: SessionStore, thread: string, turn_index = 1, agent_id = "agent-A"): void {
  store.appendEntry({
    thread_id: thread,
    parent_id: store.getLeaf(thread),
    kind: "custom",
    payload: { type: "turn_start", turn_index, agent_id },
  });
}

function turnEnd(store: SessionStore, thread: string, turn_index = 1): void {
  store.appendEntry({
    thread_id: thread,
    parent_id: store.getLeaf(thread),
    kind: "custom",
    payload: { type: "turn_end", turn_index, stop_reason: "end_turn" },
  });
}

function halt(store: SessionStore, thread: string, reason = "aborted"): void {
  store.appendEntry({
    thread_id: thread,
    parent_id: store.getLeaf(thread),
    kind: "halt",
    payload: { reason },
  });
}

function toolUse(
  store: SessionStore,
  thread: string,
  id: string,
  name: string,
  input: Record<string, unknown> = {},
): void {
  store.appendEntry({
    thread_id: thread,
    parent_id: store.getLeaf(thread),
    kind: "message",
    payload: {
      role: "assistant",
      content: [{ type: "tool_use", id, name, input }],
    },
  });
}

function toolResult(store: SessionStore, thread: string, tool_use_id: string): void {
  store.appendEntry({
    thread_id: thread,
    parent_id: store.getLeaf(thread),
    kind: "message",
    payload: {
      role: "tool",
      content: [{ type: "tool_result", tool_use_id, content: "ok", is_error: false }],
    },
  });
}

describe("S09 — detectInterruptedTurns", () => {
  let t: Awaited<ReturnType<typeof tempStore>>;
  beforeEach(async () => {
    t = await tempStore();
  });
  afterEach(async () => {
    await t.clean();
  });

  it("no turn_start anywhere → empty report", () => {
    // Append some unrelated entries.
    t.store.appendEntry({
      thread_id: t.thread,
      parent_id: t.store.getLeaf(t.thread),
      kind: "message",
      payload: { role: "user", content: "hi" },
    });
    expect(t.store.detectInterruptedTurns({ thread_id: t.thread })).toEqual([]);
  });

  it("turn_start + tool_call + tool_result → no report (completed)", () => {
    turnStart(t.store, t.thread);
    toolUse(t.store, t.thread, "tu-1", "bash", { command: "ls" });
    toolResult(t.store, t.thread, "tu-1");
    expect(t.store.detectInterruptedTurns({ thread_id: t.thread })).toEqual([]);
  });

  it("turn_start + tool_call (no result) + turn_end → no report (terminated)", () => {
    turnStart(t.store, t.thread);
    toolUse(t.store, t.thread, "tu-2", "bash", { command: "ls" });
    turnEnd(t.store, t.thread);
    expect(t.store.detectInterruptedTurns({ thread_id: t.thread })).toEqual([]);
  });

  it("turn_start + tool_call + halt → no report (halted)", () => {
    turnStart(t.store, t.thread);
    toolUse(t.store, t.thread, "tu-3", "bash", {});
    halt(t.store, t.thread);
    expect(t.store.detectInterruptedTurns({ thread_id: t.thread })).toEqual([]);
  });

  it("turn_start + tool_call (no result, no end) → orphan reported", () => {
    turnStart(t.store, t.thread, 5, "agent-ABC");
    toolUse(t.store, t.thread, "tu-orphan", "write_file", { path: "/x", content: "hi" });
    const reports = t.store.detectInterruptedTurns({ thread_id: t.thread });
    expect(reports).toHaveLength(1);
    const r = reports[0]!;
    expect(r.thread_id).toBe(t.thread);
    expect(r.orphan_tool_call_id).toBe("tu-orphan");
    expect(r.orphan_tool_name).toBe("write_file");
    expect(r.agent_id).toBe("agent-ABC");
    expect(r.turn_index).toBe(5);
    expect(r.orphan_tool_args).toEqual({ path: "/x", content: "hi" });
    expect(r.last_checkpoint_id).toBeNull();
  });

  it("multi-orphan turn surfaces with multi_orphan flag", () => {
    turnStart(t.store, t.thread);
    toolUse(t.store, t.thread, "tu-1", "tool_a");
    toolUse(t.store, t.thread, "tu-2", "tool_b");
    const reports = t.store.detectInterruptedTurns({ thread_id: t.thread });
    expect(reports).toHaveLength(1);
    expect(reports[0]!.multi_orphan).toBe(true);
  });

  it("multi-thread: only the interrupted thread shows up when scanning all", () => {
    // Thread A is clean; thread B has an orphan.
    turnStart(t.store, t.thread);
    toolUse(t.store, t.thread, "x", "t1");
    toolResult(t.store, t.thread, "x");
    turnEnd(t.store, t.thread);

    const other = t.store.create({ cwd: "/o", model: "mock" });
    turnStart(t.store, other.id);
    toolUse(t.store, other.id, "y", "t2");
    // no result, no turn_end
    const all = t.store.detectInterruptedTurns({});
    expect(all.map((r) => r.thread_id)).toEqual([other.id]);
  });

  it("includes last checkpoint id when one exists", () => {
    turnStart(t.store, t.thread);
    t.store.appendEntry({
      thread_id: t.thread,
      parent_id: t.store.getLeaf(t.thread),
      kind: "checkpoint",
      payload: {
        turn_index: 1,
        agent_id: "agent-A",
        last_tool_call_id: "prev",
        messages_since_turn_start: 2,
        state_hash: "abc",
        created_at: Date.now(),
      },
    });
    toolUse(t.store, t.thread, "tu-new", "bash");
    const reports = t.store.detectInterruptedTurns({ thread_id: t.thread });
    expect(reports).toHaveLength(1);
    expect(reports[0]!.last_checkpoint_id).not.toBeNull();
  });
});
