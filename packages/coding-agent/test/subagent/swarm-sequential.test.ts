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

/**
 * S13 T3 — sequential topology + summary handoff + stop-on-fail / continue_on_error.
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
  /** Resolve the i'th-spawned subagent. */
  settleByIndex: (index: number, outcome: Outcome) => void;
  /** All requests in factory invocation order — sequential = chronological. */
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
      cleanup: async () => { await childRuntime.destroy(); },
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

describe("S13 T3 — sequential topology", () => {
  let dir: string;
  let store: SessionStore;
  let parent: AgentRuntime;
  let fake: FakeFactory;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "oni-s13-seq-"));
    store = new SessionStore(join(dir, "s.db"));
    const t = store.create({ cwd: dir, model: "mock" });
    fake = makeFakeFactory();
    parent = new AgentRuntime({
      compiled: NOOP_COMPILED,
      threadId: t.id,
      emit: () => {},
      settings: defaultSettings(),
      skills: [],
      sessionStore: store,
      cwd: dir,
      agentIdProvider: () => "parent",
      agentRole: "root",
      subagentFactory: fake.factory,
      listParentTools: () => ["read_file"],
    });
  });

  afterEach(async () => {
    try { await parent.destroy(); } catch { /* */ }
    try { store.close(); } catch { /* */ }
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  });

  it("SC3 — chain runs in order; each summary appended into next prompt; final_summary = task[N-1].summary", async () => {
    // Each task runs once — the orchestrator awaits before spawning the next.
    // Resolve as each request comes in by polling.
    const drain = (async () => {
      // task 0
      while (fake.requests.length < 1) await new Promise((r) => setTimeout(r, 5));
      fake.settleByIndex(0, { status: "completed", summary: "S0" });
      // task 1
      while (fake.requests.length < 2) await new Promise((r) => setTimeout(r, 5));
      fake.settleByIndex(1, { status: "completed", summary: "S1" });
      // task 2
      while (fake.requests.length < 3) await new Promise((r) => setTimeout(r, 5));
      fake.settleByIndex(2, { status: "completed", summary: "S2" });
    })();
    const result = await parent.runSwarm({
      topology: "sequential",
      tasks: [
        { prompt: "alpha" },
        { prompt: "beta" },
        { prompt: "gamma" },
      ],
    });
    await drain;
    expect(result.status).toBe("completed");
    expect(result.tasks).toHaveLength(3);
    // Handoff: task[1].prompt contains "S0"; task[2].prompt contains "S1".
    expect(fake.requests[0].prompt).toBe("alpha");
    expect(fake.requests[1].prompt).toContain("beta");
    expect(fake.requests[1].prompt).toContain("Prior task summary: S0");
    expect(fake.requests[2].prompt).toContain("gamma");
    expect(fake.requests[2].prompt).toContain("Prior task summary: S1");
    expect(result.final_summary).toBe("S2");
  });

  it("SC4 — stop-on-fail: task 2 fails; task 3 never spawned", async () => {
    const drain = (async () => {
      while (fake.requests.length < 1) await new Promise((r) => setTimeout(r, 5));
      fake.settleByIndex(0, { status: "completed", summary: "ok" });
      while (fake.requests.length < 2) await new Promise((r) => setTimeout(r, 5));
      fake.settleByIndex(1, { status: "failed", halt_reason: "boom" });
    })();
    const result = await parent.runSwarm({
      topology: "sequential",
      tasks: [
        { prompt: "a" },
        { prompt: "b" },
        { prompt: "c" },
      ],
    });
    await drain;
    expect(result.status).toBe("failed");
    expect(result.tasks).toHaveLength(2);
    expect(fake.requests).toHaveLength(2);
  });

  it("SC5 — continue_on_error: task 2 fails but task 3 still spawned; status=failed", async () => {
    const drain = (async () => {
      while (fake.requests.length < 1) await new Promise((r) => setTimeout(r, 5));
      fake.settleByIndex(0, { status: "completed", summary: "S0" });
      while (fake.requests.length < 2) await new Promise((r) => setTimeout(r, 5));
      fake.settleByIndex(1, { status: "failed", halt_reason: "x" });
      while (fake.requests.length < 3) await new Promise((r) => setTimeout(r, 5));
      fake.settleByIndex(2, { status: "completed", summary: "S2" });
    })();
    const result = await parent.runSwarm({
      topology: "sequential",
      continue_on_error: true,
      tasks: [
        { prompt: "a" },
        { prompt: "b" },
        { prompt: "c" },
      ],
    });
    await drain;
    expect(result.status).toBe("failed");
    expect(result.tasks).toHaveLength(3);
    expect(result.tasks[0].status).toBe("completed");
    expect(result.tasks[1].status).toBe("failed");
    expect(result.tasks[2].status).toBe("completed");
    expect(result.final_summary).toBe("S2");
  });
});
