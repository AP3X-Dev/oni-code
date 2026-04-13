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
    model: "",
    thinking_level: "",
    agent_role: "root",
    agent_id: "agent-test",
    parent_agent_id: null,
    turn_count: 0,
    halt_reason: null,
    halt_detail: null,
    file_freshness: {},
    skill_depth: 0,
    compact_escalation_level: 0,
    subagent_brief: null,
    coordinator_brief: null,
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

describe("compaction node — S08 escalation ladder (supersedes G13a)", () => {
  it("first overflow at level 0 → compacts; patch records escalation level 1, no compaction_escalated event", async () => {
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
    const patch = await node(
      baseState({ compact_reason: "overflow", compact_escalation_level: 0, messages: [msg("a", "x".repeat(500))] }),
      {},
    );
    expect(patch.compact_escalation_level).toBe(1);
    expect(patch.halt_reason).toBeFalsy();
    expect(driverCalls).toBe(1);
  });

  it("level 3 → level 4 aborts; halt_reason set; no driver call", async () => {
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
    const patch = await node(
      baseState({
        compact_reason: "overflow",
        compact_escalation_level: 3,
        messages: [msg("a", "x".repeat(500))],
      }),
      {},
    );
    expect(patch.halt_reason).toBe("overflow_after_compact");
    expect(patch.compact_needed).toBe(false);
    expect(driverCalls).toBe(0);
  });

  it("non-overflow compactions don't bump escalation level", async () => {
    const node = makeCompactionNode({
      driver: new MockDriver([[{ type: "text_delta", text: "s" }, { type: "stop", reason: "end_turn" }]]),
      modelName: "mock",
      thinkingLevel: "off",
    });
    const patch = await node(
      baseState({ compact_reason: "threshold", compact_escalation_level: 0, messages: [msg("a", "x".repeat(500))] }),
      {},
    );
    expect(patch.compact_escalation_level).toBe(0);
    expect(patch.halt_reason).toBeFalsy();
  });
});
