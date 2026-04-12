import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeCompactionNode } from "../../src/nodes/compaction.js";
import { SessionStore } from "../../src/session-store.js";
import { MockDriver } from "../../src/llm-driver.js";
import { defaultSettings } from "../../src/defaults.js";
import type { CodingAgentState } from "../../src/state.js";
import type { Message } from "@oni.bot/core/messages";

function baseState(partial: Partial<CodingAgentState> = {}): CodingAgentState {
  return {
    messages: [],
    pending_tools: [],
    system_prompt: "",
    skills: [],
    settings: defaultSettings(),
    compact_needed: true,
    compact_reason: "threshold",
    available_tools: [],
    aborted: false,
    turn_index: 1,
    overflow_attempted: false,
    ...partial,
  };
}

function msg(id: string, content: string): Message {
  return { id, role: "user", content };
}

async function tempStore(): Promise<{ store: SessionStore; clean: () => Promise<void> }> {
  const root = await mkdtemp(join(tmpdir(), "oni-compact-node-"));
  const store = new SessionStore(join(root, "s.db"));
  return {
    store,
    clean: async () => {
      store.close();
      await rm(root, { recursive: true, force: true });
    },
  };
}

describe("compaction node — G13a: CompactionEntry persistence", () => {
  let h: Awaited<ReturnType<typeof tempStore>>;
  beforeEach(async () => { h = await tempStore(); });
  afterEach(async () => { await h.clean(); });

  it("appends a `compaction` entry to the session tree when sessionStore+threadId provided", async () => {
    const session = h.store.create({ cwd: "/t", model: "m", firstUserMessage: "hi" });
    const settings = defaultSettings();
    settings.compaction.keep_recent_tokens = 1;

    const node = makeCompactionNode({
      driver: new MockDriver([
        [{ type: "text_delta", text: "summary of older turns" }, { type: "stop", reason: "end_turn" }],
      ]),
      modelName: "mock",
      thinkingLevel: "off",
      sessionStore: h.store,
      threadId: session.id,
    });
    const state = baseState({
      settings,
      messages: [msg("a", "A".repeat(400)), msg("b", "B".repeat(400)), msg("c", "recent")],
      compact_reason: "threshold",
    });
    await node(state, {});

    const entries = h.store.entries(session.id);
    const compactionEntries = entries.filter((e) => e.kind === "compaction");
    expect(compactionEntries.length).toBe(1);
    expect(compactionEntries[0]?.payload).toMatchObject({
      trigger: "threshold",
      summary: "summary of older turns",
      from_hook: false,
    });
    expect(typeof compactionEntries[0]?.payload.first_kept_index).toBe("number");
  });

  it("tolerates sessionStore errors — graph turn still completes", async () => {
    // Close the store so appendEntry throws on writes — node should swallow.
    h.store.close();
    const node = makeCompactionNode({
      driver: new MockDriver([[{ type: "text_delta", text: "s" }, { type: "stop", reason: "end_turn" }]]),
      modelName: "mock",
      thinkingLevel: "off",
      sessionStore: h.store,
      threadId: "t-1",
    });
    const patch = await node(baseState({ messages: [msg("a", "a".repeat(500))] }), {});
    expect(patch.compact_needed).toBe(false);
  });
});

describe("compaction node — G13a: overflow retry budget", () => {
  it("second consecutive overflow → aborts, no LLM call", async () => {
    let driverCalls = 0;
    const driver = new (class {
      async *stream() {
        driverCalls += 1;
        yield { type: "text_delta" as const, text: "s" };
        yield { type: "stop" as const, reason: "end_turn" as const };
      }
    })();
    const node = makeCompactionNode({
      driver,
      modelName: "mock",
      thinkingLevel: "off",
    });
    // First overflow compaction (normal path).
    const patch1 = await node(
      baseState({ compact_reason: "overflow", overflow_attempted: false, messages: [msg("a", "x".repeat(500))] }),
      {},
    );
    expect(patch1.overflow_attempted).toBe(true);
    expect(patch1.aborted).toBeUndefined();
    expect(driverCalls).toBe(1);

    // Second overflow with the flag set — must abort and skip the summarizer.
    const patch2 = await node(
      baseState({ compact_reason: "overflow", overflow_attempted: true, messages: [msg("a", "x".repeat(500))] }),
      {},
    );
    expect(patch2.aborted).toBe(true);
    expect(patch2.compact_needed).toBe(false);
    expect(driverCalls).toBe(1); // no second driver call
  });

  it("non-overflow compactions don't mark overflow_attempted", async () => {
    const node = makeCompactionNode({
      driver: new MockDriver([[{ type: "text_delta", text: "s" }, { type: "stop", reason: "end_turn" }]]),
      modelName: "mock",
      thinkingLevel: "off",
    });
    const patch = await node(
      baseState({ compact_reason: "threshold", overflow_attempted: false, messages: [msg("a", "x".repeat(500))] }),
      {},
    );
    expect(patch.overflow_attempted).toBe(false);
  });
});
