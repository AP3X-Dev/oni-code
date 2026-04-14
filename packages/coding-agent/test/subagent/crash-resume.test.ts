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
 * S12b T2b — crash-resume reconstruction + resumeSubagent RPC.
 *
 * Scenario: parent spawns a subagent (persists thread_create + subagent_spawn
 * on the parent thread), then the runtime "crashes" (we simulate by
 * constructing a fresh AgentRuntime bound to the same SessionStore + thread).
 * On `setThreadId`, the new runtime MUST detect the orphan spawn and emit a
 * `subagent_resumable` event — no auto-spawn. The test then invokes
 * `resumeSubagent` to reconstruct the child runtime and drives it to terminal.
 */

const NOOP_COMPILED: CompiledGraphLike = {
  async *stream() {
    return;
  },
};

type FakeFactory = {
  factory: (req: SubagentSpawnRequest) => Promise<SubagentFactoryResult>;
  settleNext: (outcome: {
    status: "completed" | "failed" | "aborted";
    halt_reason?: string;
    summary?: string;
  }) => void;
  requests: SubagentSpawnRequest[];
};

function makeFakeFactory(): FakeFactory {
  const requests: SubagentSpawnRequest[] = [];
  let currentResolve:
    | ((r: {
        status: "completed" | "failed" | "aborted";
        halt_reason?: string;
        summary?: string;
      }) => void)
    | null = null;
  const factory = async (
    req: SubagentSpawnRequest,
  ): Promise<SubagentFactoryResult> => {
    requests.push(req);
    const runPromise = new Promise<{
      status: "completed" | "failed" | "aborted";
      halt_reason?: string;
      summary?: string;
    }>((resolve) => {
      currentResolve = resolve;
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
    settleNext(outcome) {
      if (currentResolve) {
        currentResolve(outcome);
        currentResolve = null;
      }
    },
  };
}

async function waitUntil(cond: () => boolean, ms = 1500): Promise<void> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (cond()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
}

describe("S12b T2b crash-resume reconstruction", () => {
  let dir: string;
  let store: SessionStore;
  let threadId: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "oni-s12b-resume-"));
    store = new SessionStore(join(dir, "s.db"));
    const t = store.create({ cwd: dir, model: "mock" });
    threadId = t.id;
  });

  afterEach(async () => {
    try {
      store.close();
    } catch {
      /* */
    }
    await rm(dir, { recursive: true, force: true });
  });

  it("setThreadId emits subagent_resumable for orphan subagent_spawn without matching end", async () => {
    // Phase 1 — parent runtime spawns a subagent + never resolves.
    const fake1 = makeFakeFactory();
    const emitted1: RpcEvent[] = [];
    const parent1 = new AgentRuntime({
      compiled: NOOP_COMPILED,
      threadId,
      emit: (e) => emitted1.push(e),
      settings: defaultSettings(),
      skills: [],
      sessionStore: store,
      agentIdProvider: () => "parent-agent",
      agentRole: "root",
      subagentFactory: fake1.factory,
      listParentTools: () => ["read_file"],
    });
    await parent1.spawnSubagent({ prompt: "long task", execution_mode: "async" });
    const [subId] = [...parent1.subagents.keys()];
    expect(subId).toBeDefined();
    // Simulate crash — destroy parent runtime WITHOUT settling the factory.
    await parent1.destroy();

    // Phase 2 — fresh parent runtime, same SessionStore + thread.
    const fake2 = makeFakeFactory();
    const emitted2: RpcEvent[] = [];
    const parent2 = new AgentRuntime({
      compiled: NOOP_COMPILED,
      threadId: "other-thread", // construct bound to a different thread...
      emit: (e) => emitted2.push(e),
      settings: defaultSettings(),
      skills: [],
      sessionStore: store,
      agentIdProvider: () => "parent-agent-recovered",
      agentRole: "root",
      subagentFactory: fake2.factory,
      listParentTools: () => ["read_file"],
    });
    // ...then rebind to the orphaned thread; setThreadId must fire the event.
    parent2.setThreadId(threadId);
    await waitUntil(
      () => emitted2.some((e) => e.type === "subagent_resumable"),
      1000,
    );
    const ev = emitted2.find((e) => e.type === "subagent_resumable") as
      | (RpcEvent & { subagent_id: string; needs_resume: boolean })
      | undefined;
    expect(ev).toBeDefined();
    expect(ev!.subagent_id).toBe(subId);
    expect(ev!.needs_resume).toBe(true);
    // And the runtime did NOT auto-spawn — no new subagent in _subagents.
    expect(parent2.subagents.size).toBe(0);
    await parent2.destroy();
  });

  it("resumeSubagent reconstructs a runtime bound to the subagent thread; status transitions running → completed", async () => {
    // Parent 1 spawns, then crashes.
    const fake1 = makeFakeFactory();
    const parent1 = new AgentRuntime({
      compiled: NOOP_COMPILED,
      threadId,
      emit: () => {},
      settings: defaultSettings(),
      skills: [],
      sessionStore: store,
      agentIdProvider: () => "parent-a",
      agentRole: "root",
      subagentFactory: fake1.factory,
      listParentTools: () => ["read_file"],
    });
    await parent1.spawnSubagent({ prompt: "recover me", execution_mode: "async" });
    const [subId] = [...parent1.subagents.keys()];
    await parent1.destroy();

    // Fresh parent; resume the orphan.
    const fake2 = makeFakeFactory();
    const emitted: RpcEvent[] = [];
    const parent2 = new AgentRuntime({
      compiled: NOOP_COMPILED,
      threadId,
      emit: (e) => emitted.push(e),
      settings: defaultSettings(),
      skills: [],
      sessionStore: store,
      agentIdProvider: () => "parent-a",
      agentRole: "root",
      subagentFactory: fake2.factory,
      listParentTools: () => ["read_file"],
    });
    // Allow the resumable-event pass from constructor to emit.
    await waitUntil(() => emitted.some((e) => e.type === "subagent_resumable"));
    // Now resume.
    const handle = await parent2.resumeSubagent({ subagent_id: subId! });
    expect(handle.subagent_id).toBe(subId);
    expect(handle.status).toBe("running");
    expect(parent2.subagents.has(subId!)).toBe(true);
    // Factory saw the reconstruct request bound to the ORIGINAL subagent thread.
    expect(fake2.requests[0]?.subagent_thread_id).toBeDefined();
    expect(fake2.requests[0]!.subagent_id).toBe(subId);
    // Drive terminal.
    fake2.settleNext({ status: "completed", summary: "resumed ok" });
    // #19 — terminal handle moves to completed-log after the resume
    // runtime transitions to completed.
    await waitUntil(() => parent2.completedSubagents.has(subId!));
    expect(parent2.completedSubagents.get(subId!)!.meta.status).toBe("completed");
    await parent2.destroy();
  });

  it("resumeSubagent throws ESUBAGENT_NOT_RESUMABLE for unknown ids", async () => {
    const fake = makeFakeFactory();
    const parent = new AgentRuntime({
      compiled: NOOP_COMPILED,
      threadId,
      emit: () => {},
      settings: defaultSettings(),
      skills: [],
      sessionStore: store,
      agentIdProvider: () => "parent-a",
      agentRole: "root",
      subagentFactory: fake.factory,
      listParentTools: () => ["read_file"],
    });
    await expect(
      parent.resumeSubagent({ subagent_id: "never-existed" }),
    ).rejects.toThrow(/ESUBAGENT_NOT_RESUMABLE/);
    await parent.destroy();
  });
});
