import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionStore } from "../../src/session-store.js";

/**
 * S09 T3 — `getLastCheckpoint` + `getToolCallByUseId`.
 */

async function tempStore(): Promise<{
  store: SessionStore;
  thread: string;
  clean: () => Promise<void>;
}> {
  const dir = await mkdtemp(join(tmpdir(), "oni-s09-cp-"));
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

function appendCheckpoint(
  store: SessionStore,
  thread: string,
  turn_index: number,
  last_tool_call_id: string | null,
  messages_length: number,
  state_hash: string,
): void {
  store.appendEntry({
    thread_id: thread,
    parent_id: store.getLeaf(thread),
    kind: "checkpoint",
    payload: {
      turn_index,
      agent_id: "agent-test",
      last_tool_call_id,
      messages_since_turn_start: messages_length,
      state_hash,
      created_at: Date.now(),
    },
  });
}

describe("S09 — SessionStore.getLastCheckpoint", () => {
  let t: Awaited<ReturnType<typeof tempStore>>;
  beforeEach(async () => {
    t = await tempStore();
  });
  afterEach(async () => {
    await t.clean();
  });

  it("returns null when no checkpoints exist", () => {
    expect(t.store.getLastCheckpoint(t.thread)).toBeNull();
  });

  it("returns the most recently appended checkpoint", () => {
    appendCheckpoint(t.store, t.thread, 1, "tc-1", 3, "hashA");
    appendCheckpoint(t.store, t.thread, 1, "tc-2", 5, "hashB");
    appendCheckpoint(t.store, t.thread, 1, "tc-3", 7, "hashC");
    const last = t.store.getLastCheckpoint(t.thread);
    expect(last).not.toBeNull();
    expect((last!.payload as Record<string, unknown>).last_tool_call_id).toBe("tc-3");
    expect((last!.payload as Record<string, unknown>).state_hash).toBe("hashC");
  });

  it("checkpoint payload carries monotonic messages_since_turn_start + state_hash", () => {
    appendCheckpoint(t.store, t.thread, 2, "tc-a", 10, "h1");
    appendCheckpoint(t.store, t.thread, 2, "tc-b", 20, "h2");
    const last = t.store.getLastCheckpoint(t.thread);
    expect((last!.payload as Record<string, unknown>).messages_since_turn_start).toBe(20);
    expect(typeof (last!.payload as Record<string, unknown>).state_hash).toBe("string");
  });
});

describe("S09 — SessionStore.getToolCallByUseId", () => {
  it("finds tool_call by tool_use_id inside a message entry's content array", async () => {
    const t = await tempStore();
    try {
      t.store.appendEntry({
        thread_id: t.thread,
        parent_id: t.store.getLeaf(t.thread),
        kind: "message",
        payload: {
          role: "assistant",
          content: [
            { type: "text", text: "running a tool" },
            { type: "tool_use", id: "tu-42", name: "bash", input: { command: "ls" } },
          ],
        },
      });
      const found = t.store.getToolCallByUseId(t.thread, "tu-42");
      expect(found).not.toBeNull();
      expect(found!.kind).toBe("message");
      const content = (found!.payload as { content: Array<{ type: string; id?: string; name?: string }> }).content;
      const tu = content.find((b) => b.type === "tool_use");
      expect(tu?.id).toBe("tu-42");
      expect(tu?.name).toBe("bash");
    } finally {
      await t.clean();
    }
  });

  it("returns null when no matching tool_use exists", async () => {
    const t = await tempStore();
    try {
      expect(t.store.getToolCallByUseId(t.thread, "missing")).toBeNull();
    } finally {
      await t.clean();
    }
  });
});
