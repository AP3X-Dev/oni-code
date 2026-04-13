import { afterAll, beforeAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentRuntime, type CompiledGraphLike } from "../../src/runtime.js";
import { SessionStore } from "../../src/session-store.js";
import { defaultSettings } from "../../src/defaults.js";
import type {
  SubagentSpawnRequest,
  SubagentFactoryResult,
} from "../../src/subagent/spawn.js";
import type { RpcEvent } from "../../src/modes/rpc.js";

/**
 * S13 GATE — integration test.
 *
 * Covers SCs 1, 3, 6, 10, 11 end-to-end with a real `AgentRuntime` parent
 * (real SessionStore, real PermissionManager-less but-real-runtime
 * subagent factories that spawn child `AgentRuntime`s). All fan_out / race
 * scenarios use N=3 per swarm-native invariants.
 */

const NOOP_COMPILED: CompiledGraphLike = { async *stream() { return; } };

type Outcome = {
  status: "completed" | "failed" | "aborted";
  halt_reason?: string;
  summary?: string;
};

type FakeFactory = {
  factory: (req: SubagentSpawnRequest) => Promise<SubagentFactoryResult>;
  settleByIndex: (index: number, outcome: Outcome) => void;
  requests: SubagentSpawnRequest[];
};

function makeFakeFactory(): FakeFactory {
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
    return {
      runtime: childRuntime,
      cleanup: async () => { await childRuntime.destroy(); },
      runPromise,
    };
  };
  return {
    factory, requests,
    settleByIndex(index, outcome) {
      const r = resolvers[index];
      if (r) { resolvers[index] = undefined as unknown as (o: Outcome) => void; r(outcome); }
      else { pending.set(index, outcome); }
    },
  };
}

describe("S13 integration gate — multi-topology swarm", () => {
  let dir: string;

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "oni-s13-it-"));
  });
  afterAll(async () => {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  });

  let store: SessionStore;
  let parent: AgentRuntime;
  let fake: FakeFactory;
  let emitted: RpcEvent[];

  beforeEach(() => {
    store = new SessionStore(join(dir, `s-${Date.now()}-${Math.random()}.db`));
    const t = store.create({ cwd: dir, model: "mock" });
    fake = makeFakeFactory();
    emitted = [];
    parent = new AgentRuntime({
      compiled: NOOP_COMPILED,
      threadId: t.id,
      emit: (e) => emitted.push(e),
      settings: defaultSettings(),
      skills: [],
      sessionStore: store,
      cwd: dir,
      agentIdProvider: () => "parent",
      agentRole: "root",
      subagentFactory: fake.factory,
      listParentTools: () => ["read_file", "grep_files"],
    });
  });

  afterEach(async () => {
    try { await parent.destroy(); } catch { /* */ }
    try { store.close(); } catch { /* */ }
  });

  // -------------------------------- SC1 (fan_out happy) + SC11 (lifecycle) ---

  it("SC1 + SC11 — fan_out N=3 happy path; lifecycle events in order; swarm metadata stamped on workers", async () => {
    setTimeout(() => {
      fake.settleByIndex(0, { status: "completed", summary: "α" });
      fake.settleByIndex(1, { status: "completed", summary: "β" });
      fake.settleByIndex(2, { status: "completed", summary: "γ" });
    }, 20);
    const r = await parent.runSwarm({
      topology: "fan_out",
      tasks: [
        { prompt: "task1" },
        { prompt: "task2" },
        { prompt: "task3" },
      ],
    });
    expect(r.status).toBe("completed");
    expect(r.tasks).toHaveLength(3);
    // SC11 — order: started < N spawns < N completions < end.
    const lifecycle = emitted
      .filter((e) => typeof e.type === "string" && e.type.startsWith("swarm_"))
      .map((e) => e.type);
    expect(lifecycle[0]).toBe("swarm_started");
    expect(lifecycle.filter((t) => t === "swarm_task_spawned")).toHaveLength(3);
    expect(lifecycle.filter((t) => t === "swarm_task_completed")).toHaveLength(3);
    expect(lifecycle[lifecycle.length - 1]).toBe("swarm_completed");
    // Worker metadata invariants.
    for (let i = 0; i < 3; i++) {
      const md = fake.requests[i].metadata as Record<string, unknown>;
      expect(md.swarm_id).toBe(r.swarm_id);
      expect(md.swarm_index).toBe(i);
    }
  });

  // -------------------------------- SC3 (sequential summary handoff) ---------

  it("SC3 — sequential N=3; summary handoff appended to next prompt; final_summary = task[N-1].summary", async () => {
    const drain = (async () => {
      while (fake.requests.length < 1) await new Promise((r) => setTimeout(r, 5));
      fake.settleByIndex(0, { status: "completed", summary: "S0" });
      while (fake.requests.length < 2) await new Promise((r) => setTimeout(r, 5));
      fake.settleByIndex(1, { status: "completed", summary: "S1" });
      while (fake.requests.length < 3) await new Promise((r) => setTimeout(r, 5));
      fake.settleByIndex(2, { status: "completed", summary: "S2" });
    })();
    const r = await parent.runSwarm({
      topology: "sequential",
      tasks: [
        { prompt: "alpha" },
        { prompt: "beta" },
        { prompt: "gamma" },
      ],
    });
    await drain;
    expect(r.status).toBe("completed");
    expect(r.final_summary).toBe("S2");
    expect(fake.requests[1].prompt).toContain("Prior task summary: S0");
    expect(fake.requests[2].prompt).toContain("Prior task summary: S1");
  });

  // -------------------------------- SC6 (race winner cancels losers) --------

  it("SC6 — race N=3; task 0 completes first; losers aborted; winner_index=0", async () => {
    setTimeout(() => fake.settleByIndex(0, { status: "completed", summary: "first!" }), 30);
    const r = await parent.runSwarm({
      topology: "race",
      tasks: [
        { prompt: "fast" },
        { prompt: "slow1" },
        { prompt: "slow2" },
      ],
    });
    expect(r.status).toBe("completed");
    expect(r.winner_index).toBe(0);
    expect(r.final_summary).toBe("first!");
    expect(r.tasks[1].status).toMatch(/aborted|cancelled/);
    expect(r.tasks[2].status).toMatch(/aborted|cancelled/);
  });

  // -------------------------------- SC10 (parent abort) ----------------------

  it("SC10 — runtime.abort() mid-swarm → swarm_aborted; result.status=aborted", async () => {
    setTimeout(() => parent.abort(), 50);
    const r = await parent.runSwarm({
      topology: "fan_out",
      tasks: [
        { prompt: "p1" },
        { prompt: "p2" },
        { prompt: "p3" },
      ],
      swarm_timeout_ms: 5_000,
    });
    expect(r.status).toBe("aborted");
    expect(emitted.some((e) => e.type === "swarm_aborted")).toBe(true);
  });

  // -------------------------------- Bonus: SessionStore lineage ------------

  it("workers register thread_create + subagent_spawn entries on parent thread", async () => {
    setTimeout(() => {
      fake.settleByIndex(0, { status: "completed", summary: "x" });
      fake.settleByIndex(1, { status: "completed", summary: "y" });
    }, 20);
    await parent.runSwarm({
      topology: "fan_out",
      tasks: [{ prompt: "a" }, { prompt: "b" }],
    });
    const entries = store.entries(
      (parent as unknown as { activeThreadId: string }).activeThreadId,
    );
    const spawnCount = entries.filter((e) => e.kind === "subagent_spawn").length;
    expect(spawnCount).toBe(2);
    const threadCreateCount = entries.filter((e) => e.kind === "thread_create").length;
    expect(threadCreateCount).toBe(2);
  });
});
