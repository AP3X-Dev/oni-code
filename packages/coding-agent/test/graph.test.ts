import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildCodingAgentGraph, compileCodingAgentGraph, routeAfterLLM } from "../src/graph.js";
import { codingAgentChannels } from "../src/state.js";
import { defaultSettings } from "../src/defaults.js";
import type { CodingAgentState } from "../src/state.js";

async function tempDb(): Promise<{ path: string; clean: () => Promise<void> }> {
  const dir = await mkdtemp(join(tmpdir(), "oni-graph-"));
  return { path: join(dir, "sessions.db"), clean: () => rm(dir, { recursive: true, force: true }) };
}

function stateOverrides(partial: Partial<CodingAgentState>): CodingAgentState {
  return {
    messages: [],
    pending_tools: [],
    system_prompt: "",
    skills: [],
    settings: defaultSettings(),
    compact_needed: false,
    compact_reason: null,
    available_tools: [],
    aborted: false,
    turn_index: 0,
    ...partial,
  };
}

describe("codingAgentChannels", () => {
  it("has exactly the expected channels (no Annotation.Root — PRP D2)", () => {
    const keys = Object.keys(codingAgentChannels).sort();
    expect(keys).toEqual(
      [
        "aborted",
        "available_tools",
        "compact_needed",
        "compact_reason",
        "messages",
        "pending_tools",
        "settings",
        "skills",
        "system_prompt",
        "turn_index",
      ].sort(),
    );
  });
});

describe("routeAfterLLM", () => {
  it("aborted beats everything", () => {
    expect(
      routeAfterLLM(
        stateOverrides({ aborted: true, compact_needed: true, pending_tools: [{ id: "t", name: "x", args: {} }] }),
      ),
    ).toBe("aborted");
  });

  it("compact beats tool and hitl", () => {
    expect(
      routeAfterLLM(
        stateOverrides({
          compact_needed: true,
          pending_tools: [{ id: "t", name: "x", args: {} }],
          settings: { ...defaultSettings(), hitl_mode: true },
        }),
      ),
    ).toBe("compact");
  });

  it("tool beats hitl", () => {
    expect(
      routeAfterLLM(
        stateOverrides({
          pending_tools: [{ id: "t", name: "x", args: {} }],
          settings: { ...defaultSettings(), hitl_mode: true },
        }),
      ),
    ).toBe("tool");
  });

  it("hitl when settings.hitl_mode = true and no pending tools", () => {
    expect(
      routeAfterLLM(stateOverrides({ settings: { ...defaultSettings(), hitl_mode: true } })),
    ).toBe("hitl");
  });

  it("done in the default case", () => {
    expect(routeAfterLLM(stateOverrides({}))).toBe("done");
  });
});

describe("buildCodingAgentGraph", () => {
  it("constructs without throwing and registers expected nodes", () => {
    const graph = buildCodingAgentGraph();
    const nodes = graph.getNodeMap();
    for (const name of [
      "system_prompt_builder",
      "llm_call",
      "tool_executor",
      "hitl",
      "compaction",
    ]) {
      expect(nodes.has(name)).toBe(true);
    }
  });
});

describe("compileCodingAgentGraph", () => {
  let db: Awaited<ReturnType<typeof tempDb>>;
  beforeEach(async () => { db = await tempDb(); });
  afterEach(async () => { await db.clean(); });

  it("compiles with a SqliteCheckpointer + interruptBefore:[hitl]", async () => {
    const { compiled, checkpointer } = await compileCodingAgentGraph({ dbPath: db.path });
    try {
      expect(compiled).toBeDefined();
      // Compiled skeleton carries resume() for HITL.
      expect(typeof compiled.resume).toBe("function");
    } finally {
      checkpointer.close();
    }
  });
});
