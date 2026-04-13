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
 * S13 T6 — parent abort propagation + swarm_timeout + lifecycle event order.
 *
 *  - SC10: parent runtime.abort() mid-swarm → swarm_aborted; result.status=aborted.
 *  - swarm_timeout (non-race) — fan_out body never finishes, timeout fires.
 */

const NOOP_COMPILED: CompiledGraphLike = {
  async *stream() { return; },
};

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

describe("S13 T6 — abort + timeout + lifecycle order", () => {
  let dir: string;
  let store: SessionStore;
  let parent: AgentRuntime;
  let fake: FakeFactory;
  let emitted: RpcEvent[];

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "oni-s13-abort-"));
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

  it("SC10 — runtime.abort() mid-swarm → swarm_aborted; result.status=aborted", async () => {
    setTimeout(() => parent.abort(), 50);
    const result = await parent.runSwarm({
      topology: "fan_out",
      tasks: [
        { prompt: "p1" },
        { prompt: "p2" },
        { prompt: "p3" },
      ],
      swarm_timeout_ms: 5_000,
    });
    expect(result.status).toBe("aborted");
    const types = emitted
      .map((e) => (e as { type?: string }).type)
      .filter((t): t is string => typeof t === "string");
    expect(types).toContain("swarm_aborted");
    // swarm_started came before swarm_aborted.
    expect(types.indexOf("swarm_started")).toBeLessThan(
      types.indexOf("swarm_aborted"),
    );
  });

  it("swarm_timeout — fan_out with no settlements → status=timed_out", async () => {
    const result = await parent.runSwarm({
      topology: "fan_out",
      tasks: [{ prompt: "x" }, { prompt: "y" }],
      swarm_timeout_ms: 80,
    });
    expect(result.status).toBe("timed_out");
    expect(emitted.some((e) => (e as { type?: string }).type === "swarm_timed_out")).toBe(true);
  });
});
