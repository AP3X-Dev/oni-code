import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionStore, deriveSessionName } from "../src/session-store.js";

async function tempDb(): Promise<{ path: string; clean: () => Promise<void> }> {
  const dir = await mkdtemp(join(tmpdir(), "oni-session-"));
  return { path: join(dir, "sessions.db"), clean: () => rm(dir, { recursive: true, force: true }) };
}

describe("deriveSessionName", () => {
  it("returns first 6 words", () => {
    expect(deriveSessionName("one two three four five six seven eight")).toBe(
      "one two three four five six",
    );
  });

  it("handles short messages and whitespace", () => {
    expect(deriveSessionName("  hello   world  ")).toBe("hello world");
    expect(deriveSessionName("")).toBe("untitled");
    expect(deriveSessionName(undefined)).toBe("untitled");
  });
});

describe("SessionStore — CRUD", () => {
  let db: Awaited<ReturnType<typeof tempDb>>;
  let store: SessionStore;
  beforeEach(async () => {
    db = await tempDb();
    store = new SessionStore(db.path);
  });
  afterEach(async () => {
    store.close();
    await db.clean();
  });

  it("create + get + list", () => {
    const a = store.create({ cwd: "/a", model: "sonnet", firstUserMessage: "hello there world friend" });
    expect(store.get(a.id)).toMatchObject({ id: a.id, name: "hello there world friend", model: "sonnet" });
    expect(store.list().map((s) => s.id)).toContain(a.id);
  });

  it("list sorts by updated_at DESC", async () => {
    const a = store.create({ cwd: "/a", model: "m" });
    // Advance time perceptibly so the second create has a later ts.
    await new Promise((r) => setTimeout(r, 5));
    const b = store.create({ cwd: "/b", model: "m" });
    const ids = store.list().map((s) => s.id);
    expect(ids[0]).toBe(b.id);
    expect(ids[1]).toBe(a.id);
  });

  it("update patches fields and bumps updated_at", async () => {
    const s = store.create({ cwd: "/a", model: "m" });
    await new Promise((r) => setTimeout(r, 5));
    const updated = store.update(s.id, { name: "renamed", model: "opus" });
    expect(updated.name).toBe("renamed");
    expect(updated.model).toBe("opus");
    expect(updated.updated_at).toBeGreaterThanOrEqual(s.updated_at);
  });

  it("delete cascades entries", () => {
    const s = store.create({ cwd: "/a", model: "m" });
    store.appendEntry({ thread_id: s.id, parent_id: null, kind: "message", payload: { role: "user" } });
    store.appendEntry({
      thread_id: s.id,
      parent_id: null,
      kind: "message",
      payload: { role: "assistant" },
    });
    expect(store.entries(s.id)).toHaveLength(2);
    store.delete(s.id);
    expect(store.get(s.id)).toBeNull();
    expect(store.entries(s.id)).toEqual([]);
  });

  it("appendEntry increments message_count only for kind=message", () => {
    const s = store.create({ cwd: "/a", model: "m" });
    store.appendEntry({ thread_id: s.id, parent_id: null, kind: "message", payload: {} });
    store.appendEntry({ thread_id: s.id, parent_id: null, kind: "label", payload: {} });
    store.appendEntry({ thread_id: s.id, parent_id: null, kind: "message", payload: {} });
    const meta = store.get(s.id);
    expect(meta?.message_count).toBe(2);
  });
});

describe("SessionStore — tree", () => {
  let db: Awaited<ReturnType<typeof tempDb>>;
  let store: SessionStore;
  beforeEach(async () => {
    db = await tempDb();
    store = new SessionStore(db.path);
  });
  afterEach(async () => {
    store.close();
    await db.clean();
  });

  it("pathFromRoot walks parent chain root→leaf", () => {
    const s = store.create({ cwd: "/a", model: "m" });
    const a = store.appendEntry({ thread_id: s.id, parent_id: null, kind: "message", payload: { n: 1 } });
    const b = store.appendEntry({ thread_id: s.id, parent_id: a.id, kind: "message", payload: { n: 2 } });
    const c = store.appendEntry({ thread_id: s.id, parent_id: b.id, kind: "message", payload: { n: 3 } });
    const path = store.pathFromRoot(c.id);
    expect(path.map((e) => e.payload.n)).toEqual([1, 2, 3]);
  });

  it("branch copies the path and injects a branch_summary", () => {
    const s = store.create({ cwd: "/a", model: "m" });
    const a = store.appendEntry({ thread_id: s.id, parent_id: null, kind: "message", payload: { n: 1 } });
    const b = store.appendEntry({ thread_id: s.id, parent_id: a.id, kind: "message", payload: { n: 2 } });
    const { new_thread_id, entries } = store.branch(s.id, b.id);
    const kinds = entries.map((e) => e.kind);
    expect(kinds.filter((k) => k === "message")).toHaveLength(2);
    expect(kinds[kinds.length - 1]).toBe("branch_summary");
    // Fresh IDs, not the originals.
    expect(entries.find((e) => e.id === a.id)).toBeUndefined();
    // New session exists.
    expect(store.get(new_thread_id)?.cwd).toBe("/a");
    expect(store.getLeaf(new_thread_id)).toBe(entries[entries.length - 1]?.id);
  });

  it("fork awaits summary provider and stamps it on the branch_summary payload", async () => {
    const s = store.create({ cwd: "/a", model: "m" });
    const a = store.appendEntry({ thread_id: s.id, parent_id: null, kind: "message", payload: { n: 1 } });
    const { new_thread_id } = await store.fork(s.id, a.id, {
      summaryProvider: async () => "summary from LLM",
    });
    const entries = store.entries(new_thread_id);
    const summary = entries.find((e) => e.kind === "branch_summary");
    expect(summary?.payload.summary).toBe("summary from LLM");
  });

  it("navigateTree({ summarize: false }) just moves the leaf", async () => {
    const s = store.create({ cwd: "/a", model: "m" });
    const a = store.appendEntry({ thread_id: s.id, parent_id: null, kind: "message", payload: {} });
    const b = store.appendEntry({ thread_id: s.id, parent_id: a.id, kind: "message", payload: {} });
    expect(store.getLeaf(s.id)).toBe(b.id);
    const { leaf } = await store.navigateTree(s.id, a.id, { summarize: false });
    expect(leaf).toBe(a.id);
    expect(store.getLeaf(s.id)).toBe(a.id);
  });

  it("navigateTree({ summarize: true }) appends branch_summary and sets leaf to it", async () => {
    const s = store.create({ cwd: "/a", model: "m" });
    const a = store.appendEntry({ thread_id: s.id, parent_id: null, kind: "message", payload: {} });
    await new Promise((r) => setTimeout(r, 5));
    const b = store.appendEntry({ thread_id: s.id, parent_id: a.id, kind: "message", payload: {} });
    await new Promise((r) => setTimeout(r, 5));
    const c = store.appendEntry({ thread_id: s.id, parent_id: b.id, kind: "message", payload: {} });
    void c;
    const { leaf } = await store.navigateTree(s.id, a.id, {
      summarize: true,
      summaryProvider: async (abandoned) => `abandoned-${abandoned.length}`,
    });
    const entries = store.entries(s.id);
    const summary = entries.find((e) => e.id === leaf);
    expect(summary?.kind).toBe("branch_summary");
    expect(summary?.payload.summary).toBe("abandoned-2");
  });

  it("navigateTree({ summarize: true }) summarizes abandoned entries when created_at timestamps collide", async () => {
    const now = vi.spyOn(Date, "now").mockReturnValue(1_711_111_111_111);
    try {
      const s = store.create({ cwd: "/a", model: "m" });
      const a = store.appendEntry({ thread_id: s.id, parent_id: null, kind: "message", payload: { n: 1 } });
      store.appendEntry({ thread_id: s.id, parent_id: a.id, kind: "message", payload: { n: 2 } });
      store.appendEntry({ thread_id: s.id, parent_id: store.getLeaf(s.id), kind: "message", payload: { n: 3 } });

      const { leaf } = await store.navigateTree(s.id, a.id, {
        summarize: true,
        summaryProvider: async (abandoned) => {
          expect(abandoned.map((e) => e.payload.n)).toEqual([2, 3]);
          return `abandoned-${abandoned.length}`;
        },
      });

      const summary = store.entries(s.id).find((e) => e.id === leaf);
      expect(summary?.kind).toBe("branch_summary");
      expect(summary?.payload.summary).toBe("abandoned-2");
    } finally {
      now.mockRestore();
    }
  });

  it("survives close + re-open", async () => {
    const s = store.create({ cwd: "/x", model: "m" });
    store.appendEntry({ thread_id: s.id, parent_id: null, kind: "message", payload: { note: "persist" } });
    store.close();
    const reopened = new SessionStore(db.path);
    try {
      expect(reopened.get(s.id)?.cwd).toBe("/x");
      expect(reopened.entries(s.id)).toHaveLength(1);
    } finally {
      reopened.close();
    }
  });
});
