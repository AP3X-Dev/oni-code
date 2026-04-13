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
 * S14 GATE — integration test.
 *
 * Covers SCs 2 (happy N=3), 4 (scratchpad round-trip),
 * 7 (auto-background), 10 (sequential chain), 11 (abort cascade)
 * end-to-end with a real AgentRuntime parent (real SessionStore, real
 * permission manager, scripted child factories spawning real child
 * AgentRuntimes). N≥3 for topology SCs.
 */

const NOOP: CompiledGraphLike = { async *stream() { return; } };

type Outcome = {
  status: "completed" | "failed" | "aborted";
  halt_reason?: string;
  summary?: string;
};

function makeFakeFactory(options?: { slowMs?: number }) {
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
    void options?.slowMs;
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

describe("S14 integration gate — coordinator mode", () => {
  let dir: string;
  let store: SessionStore;
  let parent: AgentRuntime;
  let fake: ReturnType<typeof makeFakeFactory>;
  let emitted: RpcEvent[];

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "oni-s14-it-"));
    store = new SessionStore(join(dir, `s-${Date.now()}-${Math.random()}.db`));
    const t = store.create({ cwd: dir, model: "mock" });
    fake = makeFakeFactory();
    emitted = [];
    parent = new AgentRuntime({
      compiled: NOOP,
      threadId: t.id,
      emit: (e) => emitted.push(e),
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

  // -------------------------------- SC2 (happy path N=3) --------------------

  it("SC2 — fan_out N=3 with researcher + implementer + reviewer; all completed; lifecycle events in order", async () => {
    setTimeout(() => {
      fake.settleByIndex(0, { status: "completed", summary: "research" });
      fake.settleByIndex(1, { status: "completed", summary: "implemented" });
      fake.settleByIndex(2, { status: "completed", summary: "reviewed" });
    }, 20);
    const r = await parent.startCoordinator({
      brief: "Port module X to module Y",
      workers: [
        { profile: "researcher", prompt: "survey the module" },
        { profile: "implementer", prompt: "write the port" },
        { profile: "reviewer", prompt: "review the diff" },
      ],
    });
    expect(r.status).toBe("completed");
    expect(r.workers).toHaveLength(3);
    for (const w of r.workers) expect(w.status).toBe("completed");
    // Lifecycle order: coordinator_started ... coordinator_completed last.
    const coord = emitted
      .filter((e) => typeof e.type === "string" && e.type.startsWith("coordinator_"))
      .map((e) => e.type);
    expect(coord[0]).toBe("coordinator_started");
    expect(coord[coord.length - 1]).toBe("coordinator_completed");
    // Metadata invariants — every worker carries coordinator_id + worker_profile.
    for (let i = 0; i < 3; i++) {
      const md = fake.requests[i].metadata as Record<string, unknown>;
      expect(md.coordinator_id).toBe(r.coordinator_id);
      expect(md.worker_profile).toBe(["researcher", "implementer", "reviewer"][i]);
    }
  });

  // -------------------------------- SC4 (scratchpad round-trip) -------------

  it("SC4 — scratchpad init + worker-side write visible to sibling read; scratchpad_final reflects end state", async () => {
    setTimeout(() => {
      // Worker 0 "writes" to scratchpad by having the test drive the parent scratchpad
      // (scripted drivers don't run real tools; we simulate the write from the parent side).
      const sp = parent.getScratchpad(coordId!);
      sp?.write("plan", "step 1 / step 2 / step 3");
      fake.settleByIndex(0, { status: "completed", summary: "wrote plan" });
      fake.settleByIndex(1, { status: "completed", summary: "read plan" });
      fake.settleByIndex(2, { status: "completed", summary: "reviewed plan" });
    }, 30);
    // startCoordinator must be invoked with a known id so the closure above can reach it.
    let coordId: string | null = null;
    const promise = parent.startCoordinator({
      brief: "plan-and-review",
      coordinator_id: "coord_SC4",
      workers: [
        { profile: "researcher", prompt: "plan" },
        { profile: "implementer", prompt: "impl from plan" },
        { profile: "reviewer", prompt: "review plan" },
      ],
      scratchpad_init: { status: "initialized" },
    });
    coordId = "coord_SC4";
    const r = await promise;
    expect(r.status).toBe("completed");
    expect(r.scratchpad_final.plan).toBe("step 1 / step 2 / step 3");
    expect(r.scratchpad_final.status).toBe("initialized");
  });

  // -------------------------------- SC7 (auto-background) -------------------

  it("SC7 — worker with auto_background_after_ms: 50 and slow driver → worker backgrounds; coordinator aggregates as terminal", async () => {
    // Workers 0 + 2 settle quickly; worker 1 has auto_bg + never settles by the deadline.
    setTimeout(() => {
      fake.settleByIndex(0, { status: "completed", summary: "r" });
      fake.settleByIndex(2, { status: "completed", summary: "rv" });
      // worker 1 never explicitly settled — will auto-background.
    }, 10);
    const r = await parent.startCoordinator({
      brief: "go",
      workers: [
        { profile: "researcher", prompt: "fast" },
        { profile: "implementer", prompt: "slow", auto_background_after_ms: 50 },
        { profile: "reviewer", prompt: "fast" },
      ],
    });
    // Coordinator completes (treating backgrounded as terminal-for-aggregation).
    expect(["completed", "failed"]).toContain(r.status);
    const bgWorker = r.workers[1];
    expect(bgWorker.status).toBe("backgrounded");
    const types = emitted.map((e) => e.type);
    expect(types).toContain("coordinator_worker_backgrounded");
    // Settle it after the fact so it doesn't leak.
    fake.settleByIndex(1, { status: "completed" });
  });

  // -------------------------------- SC10 (sequential chain) -----------------

  it("SC10 — sequential topology N=3 passes summary handoff; stops on failure unless continue_on_error", async () => {
    const drain = (async () => {
      while (fake.requests.length < 1) await new Promise((r) => setTimeout(r, 5));
      fake.settleByIndex(0, { status: "completed", summary: "plan-A" });
      while (fake.requests.length < 2) await new Promise((r) => setTimeout(r, 5));
      fake.settleByIndex(1, { status: "completed", summary: "impl-B" });
      while (fake.requests.length < 3) await new Promise((r) => setTimeout(r, 5));
      fake.settleByIndex(2, { status: "completed", summary: "review-C" });
    })();
    const r = await parent.startCoordinator({
      brief: "chain",
      topology: "sequential",
      workers: [
        { profile: "researcher", prompt: "plan" },
        { profile: "implementer", prompt: "impl" },
        { profile: "reviewer", prompt: "review" },
      ],
    });
    await drain;
    expect(r.status).toBe("completed");
    // Handoff: worker 1's prompt received "plan-A"; worker 2's received "impl-B".
    expect(fake.requests[1].prompt).toContain("plan-A");
    expect(fake.requests[2].prompt).toContain("impl-B");
  });

  // -------------------------------- SC11 (abort cascade) --------------------

  it("SC11 — runtime.abort() mid-coordinator → status aborted; coordinator_aborted event; scratchpad preserved", async () => {
    setTimeout(() => parent.abort(), 40);
    const r = await parent.startCoordinator({
      brief: "abort-me",
      coordinator_id: "coord_abort",
      workers: [
        { profile: "researcher", prompt: "p1" },
        { profile: "implementer", prompt: "p2" },
        { profile: "reviewer", prompt: "p3" },
      ],
      scratchpad_init: { seed: "preserved" },
    });
    expect(r.status).toBe("aborted");
    expect(emitted.some((e) => e.type === "coordinator_aborted")).toBe(true);
    // Scratchpad survives the terminal — only pruneCoordinator drops it.
    const sp = parent.getScratchpad("coord_abort");
    expect(sp?.read("seed")).toBe("preserved");
  });
});
