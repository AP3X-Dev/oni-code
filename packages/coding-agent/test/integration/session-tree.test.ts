import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtemp, rm, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DriverEvent, DriverRequest, LLMStreamDriver } from "../../src/llm-driver.js";
import { createAgentSession } from "../../src/sdk.js";
import { SessionStore } from "../../src/session-store.js";

/**
 * Integration test for Item #2: live turns must populate the session entry
 * tree with correct parent_id chaining. Pre-fix:
 *   - llm-call never persisted user/assistant entries.
 *   - tool-executor never persisted tool entries.
 *   - compaction wrote parent_id: null (breaks the tree).
 *
 * This test runs two SDK turns sequentially, then opens a fresh SessionStore
 * against the same DB and asserts the full tree shape.
 */

class ScriptedDriver implements LLMStreamDriver {
  private idx = 0;
  constructor(private readonly scripts: readonly DriverEvent[][]) {}
  async *stream(_req: DriverRequest): AsyncIterable<DriverEvent> {
    const script = this.scripts[this.idx] ?? [];
    this.idx += 1;
    for (const ev of script) yield ev;
  }
}

async function drain(iter: AsyncIterable<unknown>): Promise<void> {
  for await (const _ of iter) {
    void _;
  }
}

async function tempRoots(): Promise<{ cwd: string; configRoot: string; clean: () => Promise<void> }> {
  const root = await mkdtemp(join(tmpdir(), "oni-session-tree-"));
  const cwd = join(root, "project");
  const configRoot = join(root, "configRoot");
  await mkdir(cwd, { recursive: true });
  await mkdir(configRoot, { recursive: true });
  return { cwd, configRoot, clean: () => rm(root, { recursive: true, force: true }) };
}

describe("session entry tree (Item #2)", () => {
  let t: Awaited<ReturnType<typeof tempRoots>>;
  beforeEach(async () => {
    t = await tempRoots();
  });
  afterEach(async () => {
    await t.clean();
  });

  it("persists user + assistant entries across two turns with correct parent chain (multi-turn restart, Item #2a)", async () => {
    const driver = new ScriptedDriver([
      [
        { type: "text_delta", text: "answer1" },
        { type: "stop", reason: "end_turn" },
      ],
      [
        { type: "text_delta", text: "answer2" },
        { type: "stop", reason: "end_turn" },
      ],
    ]);

    const session = await createAgentSession({
      cwd: t.cwd,
      config_root: t.configRoot,
      driver,
    });
    const sessionId = session.id;
    try {
      await drain(session.prompt("hello"));
      await drain(session.prompt("follow-up"));
    } finally {
      await session.dispose();
    }

    const store = new SessionStore(join(t.configRoot, "sessions.db"));
    try {
      const entries = store.entries(sessionId);
      const messageEntries = entries.filter((e) => e.kind === "message");
      expect(messageEntries).toHaveLength(4);

      const [u1, a1, u2, a2] = messageEntries;
      expect(u1?.payload.role).toBe("user");
      expect(u1?.payload.content).toBe("hello");
      expect(u1?.parent_id).toBeNull();

      expect(a1?.payload.role).toBe("assistant");
      expect(a1?.payload.content).toBe("answer1");
      expect(a1?.parent_id).toBe(u1?.id);

      expect(u2?.payload.role).toBe("user");
      expect(u2?.payload.content).toBe("follow-up");
      expect(u2?.parent_id).toBe(a1?.id);

      expect(a2?.payload.role).toBe("assistant");
      expect(a2?.payload.content).toBe("answer2");
      expect(a2?.parent_id).toBe(u2?.id);
    } finally {
      store.close();
    }
  });

  it("persists user + assistant entries with correct parent chain for a single turn", async () => {
    const driver = new ScriptedDriver([
      [
        { type: "text_delta", text: "answer1" },
        { type: "stop", reason: "end_turn" },
      ],
    ]);

    const session = await createAgentSession({
      cwd: t.cwd,
      config_root: t.configRoot,
      driver,
    });
    const sessionId = session.id;
    try {
      await drain(session.prompt("hello"));
    } finally {
      await session.dispose();
    }

    const store = new SessionStore(join(t.configRoot, "sessions.db"));
    try {
      const entries = store.entries(sessionId);
      const messageEntries = entries.filter((e) => e.kind === "message");
      expect(messageEntries).toHaveLength(2);

      const [u1, a1] = messageEntries;
      expect(u1?.payload.role).toBe("user");
      expect(u1?.payload.content).toBe("hello");
      expect(u1?.parent_id).toBeNull();

      expect(a1?.payload.role).toBe("assistant");
      expect(a1?.payload.content).toBe("answer1");
      expect(a1?.parent_id).toBe(u1?.id);

      // No orphans — every non-root entry has a parent in the same thread.
      const ids = new Set(entries.map((e) => e.id));
      for (const e of entries) {
        if (e.parent_id !== null) {
          expect(ids.has(e.parent_id), `orphan entry ${e.id} references missing parent ${e.parent_id}`).toBe(true);
        }
      }
    } finally {
      store.close();
    }
  });

  it("persists tool entries between assistant and next assistant", async () => {
    // Script: assistant requests the `ls` tool, tool runs, assistant responds.
    const driver = new ScriptedDriver([
      [
        { type: "tool_call", id: "t1", name: "ls", args: { path: "." } },
        { type: "stop", reason: "tool_use" },
      ],
      [
        { type: "text_delta", text: "done" },
        { type: "stop", reason: "end_turn" },
      ],
    ]);

    const session = await createAgentSession({
      cwd: t.cwd,
      config_root: t.configRoot,
      driver,
    });
    const sessionId = session.id;
    try {
      await drain(session.prompt("list dir"));
    } finally {
      await session.dispose();
    }

    const store = new SessionStore(join(t.configRoot, "sessions.db"));
    try {
      const entries = store.entries(sessionId);
      const byRole = entries
        .filter((e) => e.kind === "message")
        .map((e) => e.payload.role as string);
      // Expected: user → assistant(tool_call) → tool → assistant(text)
      expect(byRole).toEqual(["user", "assistant", "tool", "assistant"]);

      const messages = entries.filter((e) => e.kind === "message");
      // Walk the parent chain — should be a single line.
      expect(messages[0]?.parent_id).toBeNull();
      for (let i = 1; i < messages.length; i++) {
        expect(messages[i]?.parent_id).toBe(messages[i - 1]?.id);
      }
    } finally {
      store.close();
    }
  });
});
