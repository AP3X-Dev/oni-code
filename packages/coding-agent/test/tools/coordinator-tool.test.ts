/**
 * S14 T7 — StartCoordinator tool: schema + happy invocation + validation
 * (unknown profile, empty workers, nested-coordinator rejection).
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentRuntime, type CompiledGraphLike } from "../../src/runtime.js";
import { SessionStore } from "../../src/session-store.js";
import { defaultSettings } from "../../src/defaults.js";
import {
  makeStartCoordinatorTool,
  START_COORDINATOR_PARAMETERS,
} from "../../src/tools/coordinator.js";
import type {
  SubagentSpawnRequest,
  SubagentFactoryResult,
} from "../../src/subagent/spawn.js";

const NOOP: CompiledGraphLike = { async *stream() { return; } };

type Outcome = { status: "completed" | "failed" | "aborted"; halt_reason?: string; summary?: string };

function makeFake() {
  const requests: SubagentSpawnRequest[] = [];
  const resolvers: Array<(o: Outcome) => void> = [];
  const pending = new Map<number, Outcome>();
  const factory = async (req: SubagentSpawnRequest): Promise<SubagentFactoryResult> => {
    const idx = requests.length;
    requests.push(req);
    const runPromise = new Promise<Outcome>((resolve) => {
      const q = pending.get(idx);
      if (q !== undefined) { pending.delete(idx); resolve(q); return; }
      resolvers[idx] = resolve;
    });
    const childRuntime = new AgentRuntime({
      compiled: NOOP, threadId: req.subagent_thread_id, emit: req.parentEmit,
      settings: req.settings, skills: [], agentIdProvider: () => req.subagent_id,
      agentRole: req.agent_role, parentAgentId: req.parent_agent_id,
    });
    return { runtime: childRuntime, cleanup: async () => { await childRuntime.destroy(); }, runPromise };
  };
  return {
    factory, requests,
    settle(i: number, o: Outcome) {
      const r = resolvers[i];
      if (r) { resolvers[i] = undefined as unknown as typeof r; r(o); }
      else pending.set(i, o);
    },
  };
}

describe("S14 T7 — StartCoordinator tool", () => {
  it("START_COORDINATOR_PARAMETERS declares brief + workers required", () => {
    expect(START_COORDINATOR_PARAMETERS.required).toContain("brief");
    expect(START_COORDINATOR_PARAMETERS.required).toContain("workers");
    const workers = (START_COORDINATOR_PARAMETERS.properties as { workers: { type: string } }).workers;
    expect(workers.type).toBe("array");
  });

  describe("invoking the tool", () => {
    let dir: string; let store: SessionStore; let parent: AgentRuntime; let fake: ReturnType<typeof makeFake>;
    beforeEach(async () => {
      dir = await mkdtemp(join(tmpdir(), "oni-s14-tool-"));
      store = new SessionStore(join(dir, "s.db"));
      const t = store.create({ cwd: dir, model: "mock" });
      fake = makeFake();
      parent = new AgentRuntime({
        compiled: NOOP, threadId: t.id, emit: () => {}, settings: defaultSettings(),
        skills: [], sessionStore: store, cwd: dir,
        agentIdProvider: () => "p", agentRole: "root",
        subagentFactory: fake.factory,
        listParentTools: () => [
          "read_file", "grep_files", "find_files", "list_dir", "write_file", "edit_file", "bash",
          "ScratchpadRead", "ScratchpadWrite", "ScratchpadAppend", "ScratchpadDelete",
        ],
      });
    });
    afterEach(async () => {
      try { await parent.destroy(); } catch { /* */ }
      try { store.close(); } catch { /* */ }
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    });

    it("happy invocation runs fan_out and reports completed", async () => {
      const tool = makeStartCoordinatorTool({ runtime: () => parent });
      setTimeout(() => {
        fake.settle(0, { status: "completed", summary: "r" });
        fake.settle(1, { status: "completed", summary: "i" });
      }, 20);
      const r = await tool({
        brief: "B",
        workers: [
          { profile: "researcher", prompt: "r" },
          { profile: "implementer", prompt: "i" },
        ],
      });
      expect(r.tool_name).toBe("StartCoordinator");
      expect(r.success).toBe(true);
      expect(r.output).toContain("completed");
    });

    it("validation: missing brief returns error", async () => {
      const tool = makeStartCoordinatorTool({ runtime: () => parent });
      const r = await tool({ workers: [{ profile: "researcher", prompt: "r" }] });
      expect(r.success).toBe(false);
      expect(r.error).toMatch(/brief/i);
    });

    it("validation: empty workers returns ECOORDINATOR_NO_WORKERS", async () => {
      const tool = makeStartCoordinatorTool({ runtime: () => parent });
      const r = await tool({ brief: "b", workers: [] });
      expect(r.success).toBe(false);
      expect(r.error).toContain("ECOORDINATOR_NO_WORKERS");
    });

    it("validation: unknown profile surfaces ECOORDINATOR_PROFILE_UNKNOWN", async () => {
      const tool = makeStartCoordinatorTool({ runtime: () => parent });
      const r = await tool({ brief: "b", workers: [{ profile: "nope", prompt: "x" }] });
      expect(r.success).toBe(false);
      expect(r.error).toContain("ECOORDINATOR_PROFILE_UNKNOWN");
    });

    it("nested coordinator rejected when allow_nested_coordinators=false (default)", async () => {
      // Ship a custom profile that grants StartCoordinator in its allowlist.
      const settings = defaultSettings();
      settings.coordinator.worker_profiles["nesty"] = {
        name: "nesty",
        tool_allowlist: ["read_file", "StartCoordinator"],
      };
      const customParent = new AgentRuntime({
        compiled: NOOP, threadId: store.create({ cwd: dir, model: "mock" }).id,
        emit: () => {}, settings, skills: [], sessionStore: store, cwd: dir,
        agentIdProvider: () => "p2", agentRole: "root", subagentFactory: fake.factory,
        listParentTools: () => ["read_file", "StartCoordinator"],
      });
      const tool = makeStartCoordinatorTool({ runtime: () => customParent });
      const r = await tool({
        brief: "b",
        workers: [{ profile: "nesty", prompt: "p" }],
      });
      expect(r.success).toBe(false);
      expect(r.error).toContain("ECOORDINATOR_NESTED_FORBIDDEN");
      await customParent.destroy();
    });
  });
});
