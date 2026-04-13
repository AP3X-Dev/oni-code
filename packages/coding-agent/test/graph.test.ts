import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DynamicToolRegistry } from "@oni.bot/core/registry";
import { humanMessage } from "@oni.bot/core/messages";
import {
  buildCodingAgentGraph,
  compileCodingAgentGraph,
  routeAfterLLM,
  type GraphDeps,
} from "../src/graph.js";
import { codingAgentChannels, type CodingAgentState } from "../src/state.js";
import { defaultSettings } from "../src/defaults.js";
import { MockDriver, type DriverEvent } from "../src/llm-driver.js";
import { ToolHost } from "../src/tool-host.js";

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
    overflow_attempted: false,
    model: "",
    thinking_level: "",
    agent_role: "root",
    agent_id: "",
    parent_agent_id: null,
    turn_count: 0,
    halt_reason: null,
    halt_detail: null,
    ...partial,
  };
}

function makeDeps(overrides: Partial<GraphDeps> = {}): GraphDeps {
  const toolHost = new ToolHost();
  return {
    toolHost,
    driver: new MockDriver([[{ type: "stop", reason: "end_turn" }]]),
    cwd: process.cwd(),
    configRoot: process.cwd(),
    modelName: "mock-model",
    thinkingLevel: "off",
    ...overrides,
  };
}

describe("codingAgentChannels", () => {
  it("has exactly the expected channels (no Annotation.Root — PRP D2)", () => {
    const keys = Object.keys(codingAgentChannels).sort();
    expect(keys).toEqual(
      [
        "aborted",
        "active_plan_id",
        "active_tasks",
        "agent_id",
        "agent_role",
        "available_tools",
        "compact_escalation_level",
        "compact_needed",
        "compact_reason",
        "coordinator_brief",
        "file_freshness",
        "halt_detail",
        "halt_reason",
        "messages",
        "model",
        "overflow_attempted",
        "parent_agent_id",
        "pending_tools",
        "plan_mode_active",
        "settings",
        "skill_depth",
        "skills",
        "subagent_brief",
        "subagents_running",
        "subagents_total",
        "system_prompt",
        "task_counts",
        "thinking_level",
        "turn_count",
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
  it("registers all five node names", () => {
    const graph = buildCodingAgentGraph(makeDeps());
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
    const deps = makeDeps();
    const { compiled, checkpointer } = await compileCodingAgentGraph({ ...deps, dbPath: db.path });
    try {
      expect(compiled).toBeDefined();
      expect(typeof compiled.resume).toBe("function");
    } finally {
      checkpointer.close();
    }
  });

  it("full turn: user → llm → done (no tools requested)", async () => {
    const driver = new MockDriver([
      [
        { type: "text_delta", text: "hello there" },
        { type: "stop", reason: "end_turn" },
      ],
    ]);
    const deps = makeDeps({ driver });
    const { compiled, checkpointer } = await compileCodingAgentGraph({ ...deps, dbPath: db.path });
    try {
      const threadId = `t-${Date.now()}-a`;
      const final = await compiled.invoke(
        { messages: [humanMessage("hi")] } as Partial<CodingAgentState>,
        { threadId },
      );
      const assistant = (final as CodingAgentState).messages.find((m) => m.role === "assistant");
      expect(assistant?.content).toBe("hello there");
    } finally {
      checkpointer.close();
    }
  });

  it("full turn with tool call: user → llm → tool → llm → done", async () => {
    const driver = new MockDriver([
      [
        { type: "tool_call", id: "call-1", name: "echo_test", args: { msg: "world" } },
        { type: "stop", reason: "tool_use" },
      ],
      [
        { type: "text_delta", text: "tool ran." },
        { type: "stop", reason: "end_turn" },
      ],
    ]);
    const toolHost = new ToolHost(new DynamicToolRegistry());
    toolHost.register(
      "echo_test",
      async (args) => ({
        tool_name: "echo_test",
        success: true,
        output: `echo:${String((args as { msg?: string }).msg)}`,
      }),
      { description: "test echo", parameters: { type: "object", properties: {} } },
    );
    const deps = makeDeps({ driver, toolHost });
    const { compiled, checkpointer } = await compileCodingAgentGraph({ ...deps, dbPath: db.path });
    try {
      const threadId = `t-${Date.now()}-b`;
      const final = (await compiled.invoke(
        { messages: [humanMessage("please call the tool")] } as Partial<CodingAgentState>,
        { threadId },
      )) as CodingAgentState;

      // Expect a tool message with echo:world, then a final assistant message.
      const toolMsg = final.messages.find((m) => m.role === "tool");
      expect(toolMsg?.content).toBe("echo:world");
      const lastAssistant = [...final.messages].reverse().find((m) => m.role === "assistant");
      expect(lastAssistant?.content).toBe("tool ran.");
      expect(final.pending_tools).toEqual([]);
    } finally {
      checkpointer.close();
    }
  });

  it("aborted flag reaches END cleanly", async () => {
    const events: DriverEvent[] = [{ type: "stop", reason: "end_turn" }];
    const driver = new MockDriver([events]);
    const deps = makeDeps({ driver });
    const { compiled, checkpointer } = await compileCodingAgentGraph({ ...deps, dbPath: db.path });
    try {
      const threadId = `t-${Date.now()}-c`;
      const final = (await compiled.invoke(
        { messages: [humanMessage("hi")], aborted: true } as Partial<CodingAgentState>,
        { threadId },
      )) as CodingAgentState;
      // With aborted=true, routing after llm_call sends to END.
      expect(final.aborted).toBe(true);
    } finally {
      checkpointer.close();
    }
  });
});
