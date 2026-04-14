/**
 * Opt #12 — 10-subagent swarm reliability guard.
 *
 * Exercises the parent runtime + subagent factory + swarm fan_out with
 * N=10 workers, then asserts:
 *   - result.status = "completed" with 10 task results
 *   - live `_subagents` Map drains to 0 (#19 eviction)
 *   - `_completedSubagents` log carries all 10 handles
 *   - SessionStore has subagent_spawn + subagent_end for every worker
 *   - abort_subagent on any worker id returns true idempotently from the log
 *
 * Follow-up scenario: mid-flight parent.abort() cascades to all 10,
 * every handle lands in the completed-log with status="aborted".
 *
 * Uses the scripted-driver pattern — no real LLM calls; establishes
 * the scale-invariant so a future concurrency regression under N=10
 * is caught by CI.
 */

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

const NOOP_COMPILED: CompiledGraphLike = {
  async *stream() { return; },
};

type Outcome = {
  status: "completed" | "failed" | "aborted";
  halt_reason?: string;
  summary?: string;
};

function makeFakeFactory() {
  const requests: SubagentSpawnRequest[] = [];
  const resolvers: Array<((o: Outcome) => void) | undefined> = [];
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
  function settleByIndex(index: number, outcome: Outcome): void {
    const r = resolvers[index];
    if (r) {
      resolvers[index] = undefined;
      r(outcome);
    } else {
      pending.set(index, outcome);
    }
  }
  return { factory, requests, settleByIndex };
}

const N = 10;

describe("Opt #12 — 10-subagent swarm reliability", () => {
  let dir: string;
  let store: SessionStore;
  let threadId: string;
  let parent: AgentRuntime;
  let emitted: RpcEvent[];
  let fake: ReturnType<typeof makeFakeFactory>;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "oni-opt12-"));
    store = new SessionStore(join(dir, "s.db"));
    threadId = store.create({ cwd: dir, model: "mock" }).id;
    emitted = [];
    fake = makeFakeFactory();
    const settings = defaultSettings();
    settings.subagent.max_concurrent_direct = N + 2;
    parent = new AgentRuntime({
      compiled: NOOP_COMPILED,
      threadId,
      emit: (e) => emitted.push(e),
      settings,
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

  it("happy path — N=10 fan_out completes; live Map drains, completed-log retains all", async () => {
    setTimeout(() => {
      for (let i = 0; i < N; i++) {
        fake.settleByIndex(i, { status: "completed", summary: `s${i}` });
      }
    }, 20);
    const tasks = Array.from({ length: N }, (_, i) => ({ prompt: `p${i}` }));
    const result = await parent.runSwarm({ topology: "fan_out", tasks });

    expect(result.status).toBe("completed");
    expect(result.tasks).toHaveLength(N);
    expect(result.tasks.every((t) => t.status === "completed")).toBe(true);

    // #19 eviction invariant — live Map empty, completed-log full.
    expect(parent.subagents.size).toBe(0);
    expect(parent.completedSubagents.size).toBe(N);

    // SessionStore carries terminal entries for every worker.
    const parentEntries = store.entries(threadId);
    const spawnCount = parentEntries.filter((e) => e.kind === "subagent_spawn").length;
    const endCount = parentEntries.filter((e) => e.kind === "subagent_end").length;
    expect(spawnCount).toBe(N);
    expect(endCount).toBe(N);

    // abort_subagent on any terminal id → idempotent true from the log.
    const ids = [...parent.completedSubagents.keys()];
    for (const id of ids) {
      expect(await parent.abortSubagent(id)).toBe(true);
    }

    // listSubagents returns all 10 terminal handles in start-time order.
    const listed = parent.listSubagents();
    expect(listed).toHaveLength(N);
    expect(listed.every((h) => h.status === "completed")).toBe(true);
  });

  it("mid-flight abort — parent.abort() cascades to all 10, every handle lands aborted", async () => {
    // Schedule no outcomes — workers stay running until parent aborts.
    const tasks = Array.from({ length: N }, (_, i) => ({ prompt: `p${i}` }));
    const swarmP = parent.runSwarm({ topology: "fan_out", tasks });

    // Wait until all 10 workers are live.
    const deadline = Date.now() + 2_000;
    while (Date.now() < deadline && parent.subagents.size < N) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(parent.subagents.size).toBe(N);

    parent.abort("parent_abort");

    const result = await swarmP;
    expect(result.status).toBe("aborted");

    // All workers reached terminal and moved to the completed-log.
    expect(parent.subagents.size).toBe(0);
    expect(parent.completedSubagents.size).toBe(N);
    for (const handle of parent.completedSubagents.values()) {
      expect(handle.meta.status).toBe("aborted");
    }
  });
});
