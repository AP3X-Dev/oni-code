import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentRuntime, type CompiledGraphLike } from "../../src/runtime.js";
import { SessionStore } from "../../src/session-store.js";
import { defaultSettings } from "../../src/defaults.js";
import { makeSwarmTool, SWARM_PARAMETERS } from "../../src/tools/swarm.js";
import type {
  SubagentSpawnRequest,
  SubagentFactoryResult,
} from "../../src/subagent/spawn.js";

/**
 * S13 T7 — Swarm tool: schema sanity + happy invocation + nested rejection.
 */

const NOOP_COMPILED: CompiledGraphLike = { async *stream() { return; } };

type Outcome = {
  status: "completed" | "failed" | "aborted";
  halt_reason?: string;
  summary?: string;
};

function makeFakeFactory() {
  const requests: SubagentSpawnRequest[] = [];
  const resolvers: Array<(o: Outcome) => void> = [];
  const pending: Map<number, Outcome> = new Map();
  const factory = async (req: SubagentSpawnRequest): Promise<SubagentFactoryResult> => {
    const idx = requests.length;
    requests.push(req);
    const runPromise = new Promise<Outcome>((resolve) => {
      const queued = pending.get(idx);
      if (queued !== undefined) { pending.delete(idx); resolve(queued); return; }
      resolvers[idx] = resolve;
    });
    const childRuntime = new AgentRuntime({
      compiled: NOOP_COMPILED, threadId: req.subagent_thread_id,
      emit: req.parentEmit, settings: req.settings, skills: [],
      agentIdProvider: () => req.subagent_id, agentRole: req.agent_role, parentAgentId: req.parent_agent_id,
    });
    return { runtime: childRuntime, cleanup: async () => { await childRuntime.destroy(); }, runPromise };
  };
  return {
    factory, requests,
    settleByIndex(index: number, outcome: Outcome) {
      const r = resolvers[index];
      if (r) { resolvers[index] = undefined as unknown as (o: Outcome) => void; r(outcome); }
      else { pending.set(index, outcome); }
    },
  };
}

describe("S13 T7 — Swarm tool", () => {
  it("SWARM_PARAMETERS schema declares topology + tasks required", () => {
    expect(SWARM_PARAMETERS.required).toContain("topology");
    expect(SWARM_PARAMETERS.required).toContain("tasks");
    expect((SWARM_PARAMETERS.properties as { topology: { enum: string[] } }).topology.enum)
      .toEqual(["fan_out", "sequential", "race", "debate"]);
  });

  describe("invoking the tool", () => {
    let dir: string, store: SessionStore, parent: AgentRuntime, fake: ReturnType<typeof makeFakeFactory>;
    beforeEach(async () => {
      dir = await mkdtemp(join(tmpdir(), "oni-s13-tool-"));
      store = new SessionStore(join(dir, "s.db"));
      const t = store.create({ cwd: dir, model: "mock" });
      fake = makeFakeFactory();
      parent = new AgentRuntime({
        compiled: NOOP_COMPILED, threadId: t.id, emit: () => {}, settings: defaultSettings(),
        skills: [], sessionStore: store, cwd: dir,
        agentIdProvider: () => "p", agentRole: "root",
        subagentFactory: fake.factory, listParentTools: () => ["read_file"],
      });
    });
    afterEach(async () => {
      try { await parent.destroy(); } catch { /* */ }
      try { store.close(); } catch { /* */ }
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    });

    it("happy invocation runs fan_out and reports completed", async () => {
      const tool = makeSwarmTool({ runtime: () => parent, getSettings: () => defaultSettings() });
      setTimeout(() => {
        fake.settleByIndex(0, { status: "completed", summary: "a" });
        fake.settleByIndex(1, { status: "completed", summary: "b" });
      }, 20);
      const r = await tool({
        topology: "fan_out",
        tasks: [{ prompt: "p1" }, { prompt: "p2" }],
      });
      expect(r.tool_name).toBe("Swarm");
      expect(r.success).toBe(true);
      expect(r.output).toContain("completed");
    });

    it("validation: missing topology returns error", async () => {
      const tool = makeSwarmTool({ runtime: () => parent, getSettings: () => defaultSettings() });
      const r = await tool({ tasks: [{ prompt: "x" }, { prompt: "y" }] });
      expect(r.success).toBe(false);
      expect(r.error).toContain("topology");
    });

    it("validation: missing prompt in task returns error", async () => {
      const tool = makeSwarmTool({ runtime: () => parent, getSettings: () => defaultSettings() });
      const r = await tool({ topology: "fan_out", tasks: [{}, { prompt: "y" }] });
      expect(r.success).toBe(false);
      expect(r.error).toContain("prompt");
    });

    it("nested swarm rejected when allow_nested=false", async () => {
      const tool = makeSwarmTool({ runtime: () => parent, getSettings: () => defaultSettings() });
      const r = await tool({
        topology: "fan_out",
        tasks: [
          { prompt: "p1", tool_allowlist: ["read_file", "Swarm"] },
          { prompt: "p2" },
        ],
      });
      expect(r.success).toBe(false);
      expect(r.error).toContain("ESWARM_NESTED_FORBIDDEN");
    });

    it("nested swarm permitted when allow_nested=true", async () => {
      const settings = defaultSettings();
      settings.swarm.allow_nested = true;
      // Parent must have Swarm in its allowlist for the subset check to pass.
      const customParent = new AgentRuntime({
        compiled: NOOP_COMPILED,
        threadId: store.create({ cwd: dir, model: "mock" }).id,
        emit: () => {},
        settings,
        skills: [], sessionStore: store, cwd: dir,
        agentIdProvider: () => "p2",
        agentRole: "root",
        subagentFactory: fake.factory,
        listParentTools: () => ["read_file", "Swarm"],
      });
      const tool = makeSwarmTool({ runtime: () => customParent, getSettings: () => settings });
      setTimeout(() => {
        fake.settleByIndex(0, { status: "completed" });
        fake.settleByIndex(1, { status: "completed" });
      }, 20);
      const r = await tool({
        topology: "fan_out",
        tasks: [
          { prompt: "p1", tool_allowlist: ["read_file", "Swarm"] },
          { prompt: "p2" },
        ],
      });
      expect(r.success).toBe(true);
      await customParent.destroy();
    });
  });
});
