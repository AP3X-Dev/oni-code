import { afterEach, beforeEach, describe, expect, it } from "vitest";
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
 * S13 T2 — fan_out topology + lifecycle events.
 *
 * Three scenarios:
 *  1. Happy path (N=3) — all `completed`; result.status `completed`.
 *  2. Partial failure (N=3, task[1] fails) — overall `failed`; siblings still `completed`.
 *  3. Lifecycle events emitted in order: started < N spawns < N completions < end.
 */

const NOOP_COMPILED: CompiledGraphLike = {
  async *stream() {
    return;
  },
};

type Outcome = {
  status: "completed" | "failed" | "aborted";
  halt_reason?: string;
  summary?: string;
};

type FakeFactory = {
  factory: (req: SubagentSpawnRequest) => Promise<SubagentFactoryResult>;
  /** Settle the i'th-spawned subagent (0-based). Order = factory invocation order. */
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
      if (queued !== undefined) {
        pending.delete(idx);
        resolve(queued);
        return;
      }
      resolvers[idx] = resolve;
    });
    const childRuntime = new AgentRuntime({
      compiled: NOOP_COMPILED,
      threadId: req.subagent_thread_id,
      emit: req.parentEmit,
      settings: req.settings,
      skills: [],
      agentIdProvider: () => req.subagent_id,
      agentRole: req.agent_role,
      parentAgentId: req.parent_agent_id,
    });
    return {
      runtime: childRuntime,
      cleanup: async () => {
        await childRuntime.destroy();
      },
      runPromise,
    };
  };
  return {
    factory,
    requests,
    settleByIndex(index, outcome) {
      const r = resolvers[index];
      if (r) {
        resolvers[index] = undefined as unknown as (o: Outcome) => void;
        r(outcome);
      } else {
        pending.set(index, outcome);
      }
    },
  };
}

describe("S13 T2 — fan_out topology", () => {
  let dir: string;
  let store: SessionStore;
  let threadId: string;
  let parent: AgentRuntime;
  let emitted: RpcEvent[];
  let fake: FakeFactory;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "oni-s13-fanout-"));
    store = new SessionStore(join(dir, "s.db"));
    threadId = store.create({ cwd: dir, model: "mock" }).id;
    emitted = [];
    fake = makeFakeFactory();
    parent = new AgentRuntime({
      compiled: NOOP_COMPILED,
      threadId,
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
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  });

  it("SC1 — happy path, N=3 all complete; result.status=completed", async () => {
    // Schedule outcomes before runSwarm awaits all three.
    setTimeout(() => {
      fake.settleByIndex(0, { status: "completed", summary: "a" });
      fake.settleByIndex(1, { status: "completed", summary: "b" });
      fake.settleByIndex(2, { status: "completed", summary: "c" });
    }, 20);
    const result = await parent.runSwarm({
      topology: "fan_out",
      tasks: [
        { prompt: "p1" },
        { prompt: "p2" },
        { prompt: "p3" },
      ],
    });
    expect(result.topology).toBe("fan_out");
    expect(result.status).toBe("completed");
    expect(result.tasks).toHaveLength(3);
    expect(result.tasks.every((t) => t.status === "completed")).toBe(true);
    expect(result.tasks.map((t) => t.index)).toEqual([0, 1, 2]);
    // Summaries propagate.
    expect(result.tasks[0].summary).toBe("a");
    expect(result.tasks[1].summary).toBe("b");
    expect(result.tasks[2].summary).toBe("c");
  });

  it("SC2 — partial failure surfaces overall `failed`; siblings still completed", async () => {
    setTimeout(() => {
      fake.settleByIndex(0, { status: "completed", summary: "a" });
      fake.settleByIndex(1, { status: "failed", halt_reason: "oops" });
      fake.settleByIndex(2, { status: "completed", summary: "c" });
    }, 20);
    const result = await parent.runSwarm({
      topology: "fan_out",
      tasks: [{ prompt: "1" }, { prompt: "2" }, { prompt: "3" }],
    });
    expect(result.status).toBe("failed");
    expect(result.tasks.map((t) => t.status)).toEqual([
      "completed",
      "failed",
      "completed",
    ]);
    expect(result.tasks[1].halt_reason).toBe("oops");
  });

  it("SC11 — lifecycle events emitted in order", async () => {
    setTimeout(() => {
      fake.settleByIndex(0, { status: "completed" });
      fake.settleByIndex(1, { status: "completed" });
      fake.settleByIndex(2, { status: "completed" });
    }, 20);
    const result = await parent.runSwarm({
      topology: "fan_out",
      tasks: [{ prompt: "a" }, { prompt: "b" }, { prompt: "c" }],
    });
    const lifecycle = emitted
      .filter((e) =>
        typeof e.type === "string" && e.type.startsWith("swarm_"),
      )
      .map((e) => e.type);
    // Must contain: swarm_started, 3x swarm_task_spawned, 3x swarm_task_completed, swarm_completed.
    expect(lifecycle[0]).toBe("swarm_started");
    expect(lifecycle.filter((t) => t === "swarm_task_spawned")).toHaveLength(3);
    expect(lifecycle.filter((t) => t === "swarm_task_completed")).toHaveLength(3);
    expect(lifecycle[lifecycle.length - 1]).toBe("swarm_completed");

    // First spawn precedes first completion; last completion precedes swarm_completed.
    const firstSpawnIdx = lifecycle.indexOf("swarm_task_spawned");
    const firstCompIdx = lifecycle.indexOf("swarm_task_completed");
    const lastCompIdx = lifecycle.lastIndexOf("swarm_task_completed");
    const finalIdx = lifecycle.indexOf("swarm_completed");
    expect(firstSpawnIdx).toBeLessThan(firstCompIdx);
    expect(lastCompIdx).toBeLessThan(finalIdx);

    // swarm_id stamped on every event.
    const swarmEvents = emitted.filter(
      (e) => typeof e.type === "string" && e.type.startsWith("swarm_"),
    );
    for (const e of swarmEvents) {
      expect(e.swarm_id).toBe(result.swarm_id);
    }
    // Swarm metadata stamped on every worker.
    expect(fake.requests).toHaveLength(3);
    for (let i = 0; i < 3; i++) {
      const md = fake.requests[i].metadata as Record<string, unknown> | undefined;
      expect(md?.swarm_id).toBe(result.swarm_id);
      expect(md?.swarm_index).toBe(i);
    }
  });
});
