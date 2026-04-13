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
 * S13 T5 — debate topology: contenders fan-out, judge synthesis.
 *
 *  - SC8: judge returns "winner: 1\nbecause" → winner_index=1; final_summary=judge.summary.
 *  - SC9: judge returns summary with no `winner:` marker → winner_index=-1, status=completed.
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

describe("S13 T5 — debate topology", () => {
  let dir: string;
  let store: SessionStore;
  let parent: AgentRuntime;
  let fake: FakeFactory;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "oni-s13-debate-"));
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

  it("SC8 — judge returns `winner: 1` → winner_index=1; final_summary=judge.summary", async () => {
    setTimeout(() => {
      fake.settleByIndex(0, { status: "completed", summary: "answer A" });
      fake.settleByIndex(1, { status: "completed", summary: "answer B" });
      fake.settleByIndex(2, { status: "completed", summary: "answer C" });
    }, 20);
    // Resolve judge once it's spawned (index 3).
    const drainJudge = (async () => {
      while (fake.requests.length < 4) await new Promise((r) => setTimeout(r, 5));
      fake.settleByIndex(3, {
        status: "completed",
        summary: "winner: 1\nReasoning: B is the most concise.",
      });
    })();
    const result = await parent.runSwarm({
      topology: "debate",
      tasks: [
        { prompt: "argue A" },
        { prompt: "argue B" },
        { prompt: "argue C" },
      ],
    });
    await drainJudge;
    expect(result.topology).toBe("debate");
    expect(result.status).toBe("completed");
    expect(result.winner_index).toBe(1);
    expect(result.final_summary).toContain("winner: 1");
    expect(result.tasks).toHaveLength(4); // 3 contenders + judge
    // Judge was spawned synchronously and got the 3 contender summaries.
    const judgeReq = fake.requests[3];
    expect(judgeReq.prompt).toContain("answer A");
    expect(judgeReq.prompt).toContain("answer B");
    expect(judgeReq.prompt).toContain("answer C");
    expect(judgeReq.metadata?.swarm_role).toBe("judge");
  });

  it("SC9 — judge returns summary without `winner:` marker → winner_index=-1; status=completed", async () => {
    setTimeout(() => {
      fake.settleByIndex(0, { status: "completed", summary: "A" });
      fake.settleByIndex(1, { status: "completed", summary: "B" });
    }, 20);
    const drainJudge = (async () => {
      while (fake.requests.length < 3) await new Promise((r) => setTimeout(r, 5));
      fake.settleByIndex(2, {
        status: "completed",
        summary: "I am unsure; both arguments have merit.",
      });
    })();
    const result = await parent.runSwarm({
      topology: "debate",
      tasks: [
        { prompt: "p1" },
        { prompt: "p2" },
      ],
    });
    await drainJudge;
    expect(result.status).toBe("completed");
    expect(result.winner_index).toBe(-1);
    expect(result.final_summary).toContain("unsure");
  });
});
