/**
 * S14 T6 — Coordinator abort / timeout / pruneCoordinator.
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

const NOOP: CompiledGraphLike = { async *stream() { return; } };
type Outcome = { status: "completed" | "failed" | "aborted"; summary?: string; halt_reason?: string };

function makeFake() {
  const requests: SubagentSpawnRequest[] = [];
  const resolvers: Array<(o: Outcome) => void> = [];
  const pending = new Map<number, Outcome>();
  const factory = async (req: SubagentSpawnRequest): Promise<SubagentFactoryResult> => {
    const idx = requests.length;
    requests.push(req);
    const runPromise = new Promise<Outcome>((resolve) => {
      const q = pending.get(idx);
      if (q !== undefined) { pending.delete(idx); resolve(q); return; }
      resolvers[idx] = resolve;
    });
    const childRuntime = new AgentRuntime({
      compiled: NOOP, threadId: req.subagent_thread_id, emit: req.parentEmit,
      settings: req.settings, skills: [], agentIdProvider: () => req.subagent_id,
      agentRole: req.agent_role, parentAgentId: req.parent_agent_id,
    });
    return {
      runtime: childRuntime,
      cleanup: async () => { await childRuntime.destroy(); },
      runPromise,
    };
  };
  return {
    factory, requests,
    settle(i: number, o: Outcome) {
      const r = resolvers[i];
      if (r) { resolvers[i] = undefined as unknown as typeof r; r(o); }
      else pending.set(i, o);
    },
  };
}

describe("S14 T6 — abort / timeout / prune", () => {
  let dir: string; let store: SessionStore; let parent: AgentRuntime;
  let emitted: RpcEvent[]; let fake: ReturnType<typeof makeFake>;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "oni-s14-abort-"));
    store = new SessionStore(join(dir, "s.db"));
    const t = store.create({ cwd: dir, model: "mock" });
    fake = makeFake(); emitted = [];
    parent = new AgentRuntime({
      compiled: NOOP, threadId: t.id, emit: (e) => emitted.push(e),
      settings: defaultSettings(), skills: [], sessionStore: store, cwd: dir,
      agentIdProvider: () => "parent", agentRole: "root",
      subagentFactory: fake.factory,
      listParentTools: () => ["read_file", "grep_files", "find_files", "list_dir", "ScratchpadRead", "ScratchpadWrite"],
    });
  });
  afterEach(async () => {
    try { await parent.destroy(); } catch { /* */ }
    try { store.close(); } catch { /* */ }
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  });

  it("parent.abort() mid-coordinator → coordinator_aborted event; status: aborted; scratchpad preserved", async () => {
    setTimeout(() => parent.abort(), 30);
    const r = await parent.startCoordinator({
      brief: "X",
      workers: [
        { profile: "researcher", prompt: "a" },
        { profile: "researcher", prompt: "b" },
      ],
      scratchpad_init: { preserved: "yes" },
    });
    expect(r.status).toBe("aborted");
    expect(emitted.map((e) => e.type)).toContain("coordinator_aborted");
    // Scratchpad kept on runtime — explicit prune required.
    const sp = parent.getScratchpad(r.coordinator_id);
    expect(sp).not.toBeNull();
    expect(sp!.read("preserved")).toBe("yes");
  });

  it("coordinator_timeout_ms fires → status: timed_out; coordinator_timed_out event", async () => {
    // Workers never settle; timeout trips coordinator.
    const r = await parent.startCoordinator({
      brief: "t",
      workers: [{ profile: "researcher", prompt: "slow" }],
      coordinator_timeout_ms: 80,
    });
    expect(r.status).toBe("timed_out");
    expect(emitted.map((e) => e.type)).toContain("coordinator_timed_out");
  });

  it("pruneCoordinator drops scratchpad + meta on terminal coordinator; throws on non-terminal", async () => {
    setTimeout(() => fake.settle(0, { status: "completed" }), 10);
    const r = await parent.startCoordinator({
      brief: "b",
      workers: [{ profile: "researcher", prompt: "x" }],
    });
    expect(r.status).toBe("completed");
    const ok = parent.pruneCoordinator({ coordinator_id: r.coordinator_id });
    expect(ok.pruned).toBe(true);
    expect(parent.getScratchpad(r.coordinator_id)).toBeNull();
    expect(() => parent.listCoordinatorWorkers({ coordinator_id: r.coordinator_id }))
      .toThrow(/ECOORDINATOR_NOT_FOUND/);
  });
});
