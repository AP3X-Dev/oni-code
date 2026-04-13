/**
 * S14 T5 — Coordinator lifecycle events + coordinator_brief channel.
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

describe("S14 T5 — coordinator events + brief channel", () => {
  let dir: string; let store: SessionStore; let parent: AgentRuntime;
  let emitted: RpcEvent[]; let fake: ReturnType<typeof makeFake>;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "oni-s14-evt-"));
    store = new SessionStore(join(dir, "s.db"));
    const t = store.create({ cwd: dir, model: "mock" });
    fake = makeFake(); emitted = [];
    parent = new AgentRuntime({
      compiled: NOOP, threadId: t.id, emit: (e) => emitted.push(e),
      settings: defaultSettings(), skills: [], sessionStore: store, cwd: dir,
      agentIdProvider: () => "parent", agentRole: "root",
      subagentFactory: fake.factory,
      listParentTools: () => ["read_file", "grep_files", "find_files", "list_dir", "write_file", "edit_file", "bash", "ScratchpadRead", "ScratchpadWrite", "ScratchpadAppend", "ScratchpadDelete", "TaskUpdate", "TaskList", "TaskGet"],
    });
  });
  afterEach(async () => {
    try { await parent.destroy(); } catch { /* */ }
    try { store.close(); } catch { /* */ }
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  });

  it("emits coordinator_started + coordinator_completed with topology + counts; brief set-then-cleared", async () => {
    setTimeout(() => {
      fake.settle(0, { status: "completed", summary: "r" });
      fake.settle(1, { status: "completed", summary: "i" });
    }, 10);
    const r = await parent.startCoordinator({
      brief: "Do X",
      workers: [
        { profile: "researcher", prompt: "r" },
        { profile: "implementer", prompt: "i" },
      ],
    });
    expect(r.status).toBe("completed");
    const types = emitted.map((e) => e.type);
    expect(types).toContain("coordinator_started");
    expect(types).toContain("coordinator_completed");
    const started = emitted.find((e) => e.type === "coordinator_started") as Record<string, unknown>;
    expect(started.worker_count).toBe(2);
    expect(started.topology).toBe("fan_out");
    expect(started.profiles).toEqual(["researcher", "implementer"]);
    // Brief cleared on terminal.
    expect(parent.coordinatorBrief).toBeNull();
  });

  it("coordinator_failed event on worker failure; status: failed", async () => {
    setTimeout(() => {
      fake.settle(0, { status: "completed", summary: "ok" });
      fake.settle(1, { status: "failed", halt_reason: "boom" });
    }, 10);
    const r = await parent.startCoordinator({
      brief: "b",
      workers: [
        { profile: "researcher", prompt: "r" },
        { profile: "implementer", prompt: "i" },
      ],
    });
    expect(r.status).toBe("failed");
    expect(emitted.map((e) => e.type)).toContain("coordinator_failed");
  });

  it("during run, coordinatorBrief reflects the passed brief", async () => {
    // Delay one worker terminal long enough to observe the brief mid-run.
    setTimeout(() => fake.settle(0, { status: "completed" }), 40);
    const runP = parent.startCoordinator({
      brief: "MID-RUN BRIEF",
      workers: [{ profile: "researcher", prompt: "r" }],
    });
    // yield macrotask so startCoordinator gets past setCoordinatorBrief
    await new Promise((r) => setTimeout(r, 10));
    expect(parent.coordinatorBrief).toBe("MID-RUN BRIEF");
    await runP;
    expect(parent.coordinatorBrief).toBeNull();
  });
});
