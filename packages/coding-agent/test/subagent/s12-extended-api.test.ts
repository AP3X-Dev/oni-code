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
 * S12-extended — runtime surface tests for T2e..T6e. Exercises SendMessage,
 * WaitSubagent, ListSubagents (direct + lineage), PruneSubagent, GetSubagent.
 *
 * Uses a fake factory that synthesizes a subagent AgentRuntime backed by a
 * NOOP compiled graph — real runtime semantics apply (queue + emit), but
 * we drive the child's turn_end manually via `_emitTurnEnd` helpers below.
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
  /** Driver of the most recent child's turn_end. */
  emitTurnEnd: () => void;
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
  let currentChild: AgentRuntime | null = null;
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
    currentChild = childRuntime;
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
    emitTurnEnd: () => {
      // The child's deps.emit IS the bridge's subagentEmit — firing turn_end
      // here triggers the bridge's onEvent callback and thus flushes
      // turnEndWaiters on the parent handle.
      if (currentChild) {
        (currentChild as unknown as { deps: { emit: (e: RpcEvent) => void } }).deps.emit({
          type: "turn_end",
          turn_index: 1,
          stop_reason: "end_turn",
        });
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

async function buildParent() {
  const dir = await mkdtemp(join(tmpdir(), "oni-s12e-"));
  const store = new SessionStore(join(dir, "s.db"));
  const thread = store.create({ cwd: dir, model: "mock" });
  const emitted: RpcEvent[] = [];
  const fake = makeFakeFactory();
  const runtime = new AgentRuntime({
    compiled: NOOP_COMPILED,
    threadId: thread.id,
    emit: (e) => emitted.push(e),
    settings: defaultSettings(),
    skills: [],
    sessionStore: store,
    agentIdProvider: () => "parent-agent",
    agentRole: "root",
    subagentFactory: fake.factory,
    listParentTools: () => ["read_file", "grep_files", "write_file"],
  });
  return {
    runtime,
    store,
    thread,
    emitted,
    fake,
    cleanup: async () => {
      await runtime.destroy();
      store.close();
      await rm(dir, { recursive: true, force: true });
    },
  };
}

describe("S12-extended runtime surface (T2e..T6e)", () => {
  let ctx: Awaited<ReturnType<typeof buildParent>>;

  beforeEach(async () => {
    ctx = await buildParent();
  });

  afterEach(async () => {
    await ctx.cleanup();
  });

  // --- T2e SendMessage -----------------------------------------------------

  it("T2e — SendMessage enqueues into subagent follow_up queue + emits subagent_message_sent + persists subagent_message entry", async () => {
    await ctx.runtime.spawnSubagent({
      prompt: "start",
      execution_mode: "async",
    });
    const [subId] = [...ctx.runtime.subagents.keys()];
    expect(subId).toBeDefined();
    const handle = ctx.runtime.subagents.get(subId!)!;
    const before = handle.runtime.queueSnapshot.follow_up.length;
    const r = await ctx.runtime.sendMessageToSubagent({
      subagent_id: subId!,
      message: "hello subagent",
    });
    expect(r.waited).toBe(false);
    expect(r.timed_out).toBe(false);
    expect(r.enqueued_item_id).toBeDefined();
    // Queue grew.
    expect(handle.runtime.queueSnapshot.follow_up.length).toBe(before + 1);
    expect(handle.runtime.queueSnapshot.follow_up[before]!.text).toBe("hello subagent");
    // Parent event.
    expect(ctx.emitted.find((e) => e.type === "subagent_message_sent")).toBeDefined();
    // SessionStore entry on subagent's thread.
    const subEntries = ctx.store.entries(handle.meta.subagent_thread_id);
    expect(subEntries.some((e) => e.kind === "subagent_message")).toBe(true);
    // Settle for clean teardown.
    ctx.fake.settleNext({ status: "completed" });
  });

  it("T2e — SendMessage({wait: true}) blocks until subagent emits turn_end", async () => {
    await ctx.runtime.spawnSubagent({
      prompt: "start",
      execution_mode: "async",
    });
    const [subId] = [...ctx.runtime.subagents.keys()];
    // Fire turn_end shortly after we kick off the wait.
    setTimeout(() => ctx.fake.emitTurnEnd(), 50);
    const r = await ctx.runtime.sendMessageToSubagent({
      subagent_id: subId!,
      message: "tell me when done",
      wait: true,
      timeout_ms: 2_000,
    });
    expect(r.waited).toBe(true);
    expect(r.timed_out).toBe(false);
    ctx.fake.settleNext({ status: "completed" });
  });

  it("T2e — SendMessage({wait: true}) times out cleanly", async () => {
    await ctx.runtime.spawnSubagent({
      prompt: "start",
      execution_mode: "async",
    });
    const [subId] = [...ctx.runtime.subagents.keys()];
    const r = await ctx.runtime.sendMessageToSubagent({
      subagent_id: subId!,
      message: "will time out",
      wait: true,
      timeout_ms: 80,
    });
    expect(r.waited).toBe(true);
    expect(r.timed_out).toBe(true);
    ctx.fake.settleNext({ status: "completed" });
  });

  it("T2e — SendMessage rejects unknown id with ESUBAGENT_NOT_FOUND and terminal subagent with ESUBAGENT_TERMINAL", async () => {
    await expect(
      ctx.runtime.sendMessageToSubagent({ subagent_id: "nope", message: "x" }),
    ).rejects.toThrow(/ESUBAGENT_NOT_FOUND/);

    await ctx.runtime.spawnSubagent({
      prompt: "start",
      execution_mode: "async",
    });
    const [subId] = [...ctx.runtime.subagents.keys()];
    // Settle the subagent — status becomes completed.
    ctx.fake.settleNext({ status: "completed" });
    // #19 — terminal handle moves to completed-log; poll there.
    await waitUntil(() => ctx.runtime.completedSubagents.has(subId!));
    await expect(
      ctx.runtime.sendMessageToSubagent({ subagent_id: subId!, message: "too late" }),
    ).rejects.toThrow(/ESUBAGENT_TERMINAL/);
  });

  // --- T3e WaitSubagent ----------------------------------------------------

  it("T3e — WaitSubagent resolves when subagent reaches terminal", async () => {
    await ctx.runtime.spawnSubagent({
      prompt: "start",
      execution_mode: "async",
    });
    const [subId] = [...ctx.runtime.subagents.keys()];
    setTimeout(() => ctx.fake.settleNext({ status: "completed", summary: "ok" }), 50);
    const r = await ctx.runtime.waitSubagent({
      subagent_id: subId!,
      timeout_ms: 2_000,
    });
    expect(r.status).toBe("completed");
    expect(r.handle.subagent_id).toBe(subId);
  });

  it("T3e — WaitSubagent throws ESUBAGENT_WAIT_TIMEOUT when subagent stays running", async () => {
    await ctx.runtime.spawnSubagent({
      prompt: "start",
      execution_mode: "async",
    });
    const [subId] = [...ctx.runtime.subagents.keys()];
    await expect(
      ctx.runtime.waitSubagent({ subagent_id: subId!, timeout_ms: 80 }),
    ).rejects.toThrow(/ESUBAGENT_WAIT_TIMEOUT/);
    ctx.fake.settleNext({ status: "completed" });
  });

  // --- T4e ListSubagents ---------------------------------------------------

  it("T4e — ListSubagents direct scope returns in-memory handles", async () => {
    await ctx.runtime.spawnSubagent({
      prompt: "a",
      execution_mode: "async",
    });
    await ctx.runtime.spawnSubagent({
      prompt: "b",
      execution_mode: "async",
    });
    const list = ctx.runtime.listSubagents({ scope: "direct" });
    expect(list.length).toBe(2);
    expect(new Set(list.map((h) => h.status))).toEqual(new Set(["running"]));
    ctx.fake.settleNext({ status: "completed" });
    ctx.fake.settleNext({ status: "completed" });
  });

  it("T4e — ListSubagents lineage scope falls back to direct when no descendants in session-store (N=2)", async () => {
    await ctx.runtime.spawnSubagent({
      prompt: "a",
      execution_mode: "async",
    });
    const list = ctx.runtime.listSubagents({ scope: "lineage" });
    // N=2 — one descendant.
    expect(list.length).toBe(1);
    ctx.fake.settleNext({ status: "completed" });
  });

  // --- T5e PruneSubagent ---------------------------------------------------

  it("T5e — PruneSubagent drops terminal handle and emits subagent_pruned", async () => {
    await ctx.runtime.spawnSubagent({
      prompt: "a",
      execution_mode: "async",
    });
    const [subId] = [...ctx.runtime.subagents.keys()];
    ctx.fake.settleNext({ status: "completed" });
    // #19 — terminal handle moves to completed-log; poll there.
    await waitUntil(() => ctx.runtime.completedSubagents.has(subId!));
    const r = await ctx.runtime.pruneSubagent({ subagent_id: subId! });
    expect(r.pruned).toBe(true);
    expect(ctx.runtime.subagents.has(subId!)).toBe(false);
    expect(ctx.runtime.completedSubagents.has(subId!)).toBe(false);
    expect(ctx.emitted.find((e) => e.type === "subagent_pruned")).toBeDefined();
  });

  it("T5e — PruneSubagent refuses running subagent with ESUBAGENT_NON_TERMINAL; remove_worktree on non-worktree handle is a no-op flag", async () => {
    await ctx.runtime.spawnSubagent({
      prompt: "a",
      execution_mode: "async",
    });
    const [subId] = [...ctx.runtime.subagents.keys()];
    await expect(
      ctx.runtime.pruneSubagent({ subagent_id: subId! }),
    ).rejects.toThrow(/ESUBAGENT_NON_TERMINAL/);
    // Handle still present.
    expect(ctx.runtime.subagents.has(subId!)).toBe(true);
    // Running subagent with remove_worktree still fails on NON_TERMINAL first.
    await expect(
      ctx.runtime.pruneSubagent({ subagent_id: subId!, remove_worktree: true }),
    ).rejects.toThrow(/ESUBAGENT_NON_TERMINAL/);
    ctx.fake.settleNext({ status: "completed" });
  });

  // --- T6e GetSubagent -----------------------------------------------------

  it("T6e — GetSubagent returns handle for known id; throws ESUBAGENT_NOT_FOUND for unknown", async () => {
    await ctx.runtime.spawnSubagent({
      prompt: "a",
      execution_mode: "async",
    });
    const [subId] = [...ctx.runtime.subagents.keys()];
    const h = ctx.runtime.getSubagent({ subagent_id: subId! });
    expect(h.subagent_id).toBe(subId);
    expect(() => ctx.runtime.getSubagent({ subagent_id: "missing" })).toThrow(
      /ESUBAGENT_NOT_FOUND/,
    );
    ctx.fake.settleNext({ status: "completed" });
  });
});
