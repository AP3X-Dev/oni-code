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
 * S13 T4 — race topology.
 *
 *  - SC6: winner cancels losers within race_loser_grace_ms; winner_index = 0.
 *  - SC7: no task completes before swarm_timeout_ms → status `timed_out`.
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
  settleByIndex: (index: number, outcome: Outcome) => void;
  /** True when the index'th subagent's runtime.abort() has been called. */
  abortedFlags: boolean[];
  requests: SubagentSpawnRequest[];
};

function makeFakeFactory(): FakeFactory {
  const requests: SubagentSpawnRequest[] = [];
  const resolvers: Array<(o: Outcome) => void> = [];
  const pending: Map<number, Outcome> = new Map();
  const abortedFlags: boolean[] = [];
  const factory = async (req: SubagentSpawnRequest): Promise<SubagentFactoryResult> => {
    const idx = requests.length;
    requests.push(req);
    abortedFlags[idx] = false;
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
    // Spy on abort() — when called, mark and resolve as aborted.
    const origAbort = childRuntime.abort.bind(childRuntime);
    childRuntime.abort = () => {
      abortedFlags[idx] = true;
      origAbort();
    };
    return {
      runtime: childRuntime,
      cleanup: async () => { await childRuntime.destroy(); },
      runPromise,
    };
  };
  return {
    factory,
    requests,
    abortedFlags,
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

describe("S13 T4 — race topology", () => {
  let dir: string;
  let store: SessionStore;
  let parent: AgentRuntime;
  let fake: FakeFactory;
  let emitted: RpcEvent[];

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "oni-s13-race-"));
    store = new SessionStore(join(dir, "s.db"));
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
      listParentTools: () => ["read_file"],
    });
  });

  afterEach(async () => {
    try { await parent.destroy(); } catch { /* */ }
    try { store.close(); } catch { /* */ }
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  });

  it("SC6 — winner_index=0 when task 0 completes first; losers cancelled", async () => {
    // Task 0 finishes fast; tasks 1+2 sit running.
    setTimeout(() => fake.settleByIndex(0, { status: "completed", summary: "winner" }), 30);
    const result = await parent.runSwarm({
      topology: "race",
      tasks: [
        { prompt: "fast" },
        { prompt: "slow1" },
        { prompt: "slow2" },
      ],
    });
    expect(result.topology).toBe("race");
    expect(result.status).toBe("completed");
    expect(result.winner_index).toBe(0);
    expect(result.final_summary).toBe("winner");
    expect(result.tasks[0].status).toBe("completed");
    // Losers were aborted (either via subagent abort or explicit cancel).
    // After parent.abortSubagent runs they transition to "aborted".
    expect(result.tasks[1].status).toMatch(/aborted|cancelled/);
    expect(result.tasks[2].status).toMatch(/aborted|cancelled/);
    expect(fake.abortedFlags[1]).toBe(true);
    expect(fake.abortedFlags[2]).toBe(true);
  });

  it("SC7 — no task completes before swarm_timeout_ms → status=timed_out", async () => {
    // Never settle; let timeout fire.
    const result = await parent.runSwarm({
      topology: "race",
      tasks: [
        { prompt: "x" },
        { prompt: "y" },
      ],
      swarm_timeout_ms: 80,
    });
    expect(result.status).toBe("timed_out");
    expect(result.tasks).toHaveLength(2);
    // swarm_timed_out event emitted.
    expect(
      emitted.some((e) => (e as { type?: string }).type === "swarm_timed_out"),
    ).toBe(true);
  });
});
