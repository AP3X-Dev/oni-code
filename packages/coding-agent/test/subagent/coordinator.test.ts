/**
 * S14 T4 — Coordinator core orchestration. Tests profile resolution,
 * scratchpad seeding, metadata injection, auto_background default
 * precedence. Uses a scripted `subagentFactory` (live runtime, no mocks).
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

const NOOP: CompiledGraphLike = { async *stream() { return; } };

type Outcome = {
  status: "completed" | "failed" | "aborted";
  halt_reason?: string;
  summary?: string;
};

function makeFakeFactory() {
  const requests: SubagentSpawnRequest[] = [];
  const resolvers: Array<(o: Outcome) => void> = [];
  const pending = new Map<number, Outcome>();
  const factory = async (req: SubagentSpawnRequest): Promise<SubagentFactoryResult> => {
    const idx = requests.length;
    requests.push(req);
    const runPromise = new Promise<Outcome>((resolve) => {
      const queued = pending.get(idx);
      if (queued !== undefined) { pending.delete(idx); resolve(queued); return; }
      resolvers[idx] = resolve;
    });
    const childRuntime = new AgentRuntime({
      compiled: NOOP,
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
    settleByIndex(index: number, outcome: Outcome) {
      const r = resolvers[index];
      if (r) { resolvers[index] = undefined as unknown as (o: Outcome) => void; r(outcome); }
      else { pending.set(index, outcome); }
    },
  };
}

describe("S14 T4 — coordinator core", () => {
  let dir: string;
  let store: SessionStore;
  let parent: AgentRuntime;
  let fake: ReturnType<typeof makeFakeFactory>;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "oni-s14-core-"));
    store = new SessionStore(join(dir, `s-${Date.now()}.db`));
    const t = store.create({ cwd: dir, model: "mock" });
    fake = makeFakeFactory();
    parent = new AgentRuntime({
      compiled: NOOP,
      threadId: t.id,
      emit: () => {},
      settings: defaultSettings(),
      skills: [],
      sessionStore: store,
      cwd: dir,
      agentIdProvider: () => "parent",
      agentRole: "root",
      subagentFactory: fake.factory,
      listParentTools: () => [
        "read_file", "grep_files", "find_files", "list_dir",
        "write_file", "edit_file", "bash",
        "ScratchpadRead", "ScratchpadWrite", "ScratchpadAppend", "ScratchpadDelete",
        "TaskCreate", "TaskUpdate", "TaskList", "TaskGet", "TaskStop",
      ],
    });
  });

  afterEach(async () => {
    try { await parent.destroy(); } catch { /* */ }
    try { store.close(); } catch { /* */ }
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  });

  it("fan_out N=3 with mixed profiles; all completed; per-worker metadata stamped with coordinator_id + worker_profile", async () => {
    setTimeout(() => {
      fake.settleByIndex(0, { status: "completed", summary: "research done" });
      fake.settleByIndex(1, { status: "completed", summary: "implemented" });
      fake.settleByIndex(2, { status: "completed", summary: "reviewed" });
    }, 15);
    const r = await parent.startCoordinator({
      brief: "Port the thing",
      workers: [
        { profile: "researcher", prompt: "survey code" },
        { profile: "implementer", prompt: "write code" },
        { profile: "reviewer", prompt: "review diff" },
      ],
    });
    expect(r.status).toBe("completed");
    expect(r.workers).toHaveLength(3);
    expect(r.workers[0].profile).toBe("researcher");
    expect(r.workers[1].profile).toBe("implementer");
    expect(r.workers[2].profile).toBe("reviewer");
    for (let i = 0; i < 3; i++) {
      const md = fake.requests[i].metadata as Record<string, unknown>;
      expect(md.coordinator_id).toBe(r.coordinator_id);
      expect(md.worker_profile).toBe(["researcher", "implementer", "reviewer"][i]);
    }
  });

  it("unknown profile → ECOORDINATOR_PROFILE_UNKNOWN before any worker spawned", async () => {
    await expect(
      parent.startCoordinator({
        brief: "x",
        workers: [{ profile: "nope_not_a_profile", prompt: "x" }],
      }),
    ).rejects.toThrow(/ECOORDINATOR_PROFILE_UNKNOWN/);
    expect(fake.requests).toHaveLength(0);
  });

  it("empty workers → ECOORDINATOR_NO_WORKERS", async () => {
    await expect(
      parent.startCoordinator({ brief: "x", workers: [] }),
    ).rejects.toThrow(/ECOORDINATOR_NO_WORKERS/);
  });

  it("per-worker tool_allowlist is resolved from profile + override; brief appended to system_prompt", async () => {
    setTimeout(() => {
      fake.settleByIndex(0, { status: "completed", summary: "ok" });
    }, 10);
    const r = await parent.startCoordinator({
      brief: "TEST BRIEF",
      workers: [{ profile: "researcher", prompt: "x" }],
    });
    expect(r.status).toBe("completed");
    const req = fake.requests[0];
    // Profile allowlist survived through spawn request.
    expect(req.tool_allowlist).toContain("read_file");
    expect(req.tool_allowlist).not.toContain("write_file");
    // Brief was appended to the system prompt (via system_prompt suffix path).
    expect(req.system_prompt ?? "").toContain("TEST BRIEF");
  });

  it("scratchpad_init seeds keys before workers spawn; read via runtime.getScratchpad", async () => {
    setTimeout(() => fake.settleByIndex(0, { status: "completed" }), 10);
    const r = await parent.startCoordinator({
      brief: "b",
      workers: [{ profile: "researcher", prompt: "x" }],
      scratchpad_init: { plan: "initial plan" },
    });
    expect(r.scratchpad_final.plan).toBe("initial plan");
  });
});
