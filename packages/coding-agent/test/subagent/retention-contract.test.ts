/**
 * Opt #19 — retention contract for post-terminal subagent handles.
 *
 * Contract:
 *   - Terminal (completed / failed / aborted) handles leave the live
 *     `_subagents` Map and move to a bounded `_completedSubagents` log.
 *   - `listSubagents` returns the union of both (live + completed).
 *   - `waitSubagent` falls back to the completed-log so post-terminal
 *     waits still return the final status instead of ESUBAGENT_NOT_FOUND.
 *   - `sendMessageToSubagent` surfaces ESUBAGENT_TERMINAL (not
 *     ESUBAGENT_NOT_FOUND) for a terminal id.
 *   - `pruneSubagent` drops from the completed-log when the handle
 *     lives there; still rejects live/non-terminal handles with
 *     ESUBAGENT_NON_TERMINAL.
 *   - Completed-log is bounded by `settings.subagent.completed_log_size`;
 *     eviction drops oldest-first in insertion order.
 *   - `destroy()` clears both Maps.
 */

import { afterEach, describe, expect, it } from "vitest";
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

interface PendingChild {
  req: SubagentSpawnRequest;
  settle: (outcome: {
    status: "completed" | "failed" | "aborted";
    halt_reason?: string;
    summary?: string;
  }) => void;
}

function makeFactory() {
  const pending: PendingChild[] = [];
  const factory = async (req: SubagentSpawnRequest): Promise<SubagentFactoryResult> => {
    let resolve!: PendingChild["settle"];
    const runPromise = new Promise<{
      status: "completed" | "failed" | "aborted";
      halt_reason?: string;
      summary?: string;
    }>((r) => { resolve = r; });
    pending.push({ req, settle: resolve });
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
  return { factory, pending };
}

async function buildParent(overrides?: { completed_log_size?: number }) {
  const dir = await mkdtemp(join(tmpdir(), "oni-opt19-"));
  const store = new SessionStore(join(dir, "s.db"));
  const thread = store.create({ cwd: dir, model: "mock" });
  const emitted: RpcEvent[] = [];
  const fake = makeFactory();
  const settings = defaultSettings();
  if (overrides?.completed_log_size !== undefined) {
    settings.subagent.completed_log_size = overrides.completed_log_size;
  }
  // Raise the concurrency cap so the bounded-log test can fan out.
  settings.subagent.max_concurrent_direct = 20;
  const runtime = new AgentRuntime({
    compiled: NOOP_COMPILED,
    threadId: thread.id,
    emit: (e) => emitted.push(e),
    settings,
    skills: [],
    sessionStore: store,
    agentIdProvider: () => "parent-agent",
    agentRole: "root",
    subagentFactory: fake.factory,
    listParentTools: () => ["read_file", "grep_files", "write_file", "bash"],
  });
  return {
    runtime,
    store,
    thread,
    emitted,
    fake,
    cleanup: async () => {
      store.close();
      await rm(dir, { recursive: true, force: true });
    },
  };
}

async function waitForCount(ctx: { fake: { pending: PendingChild[] } }, n: number): Promise<void> {
  const deadline = Date.now() + 2_000;
  while (Date.now() < deadline) {
    if (ctx.fake.pending.length >= n) return;
    await new Promise((r) => setTimeout(r, 10));
  }
}

describe("Opt #19 — subagent retention contract", () => {
  let ctx: Awaited<ReturnType<typeof buildParent>>;

  afterEach(async () => { await ctx.cleanup(); });

  it("listSubagents returns terminal handles from the completed-log", async () => {
    ctx = await buildParent();
    const spawnP = ctx.runtime.spawnSubagent({
      prompt: "p",
      execution_mode: "sync",
      timeout_ms: 5_000,
    });
    await waitForCount(ctx, 1);
    ctx.fake.pending[0]!.settle({ status: "completed", summary: "done" });
    await spawnP;
    expect(ctx.runtime.subagents.size).toBe(0);
    expect(ctx.runtime.completedSubagents.size).toBe(1);
    const handles = ctx.runtime.listSubagents();
    expect(handles).toHaveLength(1);
    expect(handles[0]?.status).toBe("completed");
    expect(handles[0]?.summary).toBe("done");
  });

  it("waitSubagent falls back to the completed-log for terminal ids", async () => {
    ctx = await buildParent();
    const spawnP = ctx.runtime.spawnSubagent({
      prompt: "p",
      execution_mode: "sync",
      timeout_ms: 5_000,
    });
    await waitForCount(ctx, 1);
    const id = ctx.fake.pending[0]!.req.subagent_id;
    ctx.fake.pending[0]!.settle({ status: "failed", halt_reason: "boom" });
    await spawnP;
    const waited = await ctx.runtime.waitSubagent({ subagent_id: id });
    expect(waited.status).toBe("failed");
    expect(waited.halt_reason).toBe("boom");
  });

  it("sendMessageToSubagent on a terminal id throws ESUBAGENT_TERMINAL", async () => {
    ctx = await buildParent();
    const spawnP = ctx.runtime.spawnSubagent({
      prompt: "p",
      execution_mode: "sync",
      timeout_ms: 5_000,
    });
    await waitForCount(ctx, 1);
    const id = ctx.fake.pending[0]!.req.subagent_id;
    ctx.fake.pending[0]!.settle({ status: "completed" });
    await spawnP;
    await expect(
      ctx.runtime.sendMessageToSubagent({ subagent_id: id, message: "late" }),
    ).rejects.toThrow(/ESUBAGENT_TERMINAL/);
  });

  it("pruneSubagent drops a handle from the completed-log", async () => {
    ctx = await buildParent();
    const spawnP = ctx.runtime.spawnSubagent({
      prompt: "p",
      execution_mode: "sync",
      timeout_ms: 5_000,
    });
    await waitForCount(ctx, 1);
    const id = ctx.fake.pending[0]!.req.subagent_id;
    ctx.fake.pending[0]!.settle({ status: "completed" });
    await spawnP;
    expect(ctx.runtime.completedSubagents.size).toBe(1);
    const result = await ctx.runtime.pruneSubagent({ subagent_id: id });
    expect(result.pruned).toBe(true);
    expect(ctx.runtime.completedSubagents.size).toBe(0);
    expect(ctx.runtime.listSubagents()).toHaveLength(0);
  });

  it("pruneSubagent on a live (non-terminal) handle still throws ESUBAGENT_NON_TERMINAL", async () => {
    ctx = await buildParent();
    const spawnP = ctx.runtime.spawnSubagent({
      prompt: "p",
      execution_mode: "async",
      timeout_ms: 60_000,
    });
    await spawnP; // async — returns immediately
    await waitForCount(ctx, 1);
    const id = ctx.fake.pending[0]!.req.subagent_id;
    await expect(
      ctx.runtime.pruneSubagent({ subagent_id: id }),
    ).rejects.toThrow(/ESUBAGENT_NON_TERMINAL/);
    // Clean up so afterEach's rmdir doesn't race live handles.
    ctx.fake.pending[0]!.settle({ status: "completed" });
  });

  it("completed-log is bounded; oldest entries evict first", async () => {
    ctx = await buildParent({ completed_log_size: 3 });
    const ids: string[] = [];
    // Spawn + settle 5 sequentially so insertion order is deterministic.
    for (let i = 0; i < 5; i++) {
      const p = ctx.runtime.spawnSubagent({
        prompt: `p${i}`,
        execution_mode: "sync",
        timeout_ms: 5_000,
      });
      await waitForCount(ctx, i + 1);
      ids.push(ctx.fake.pending[i]!.req.subagent_id);
      ctx.fake.pending[i]!.settle({ status: "completed", summary: `s${i}` });
      await p;
    }
    expect(ctx.runtime.subagents.size).toBe(0);
    expect(ctx.runtime.completedSubagents.size).toBe(3);
    // Oldest two (ids[0], ids[1]) evicted; newest three retained.
    expect(ctx.runtime.completedSubagents.has(ids[0]!)).toBe(false);
    expect(ctx.runtime.completedSubagents.has(ids[1]!)).toBe(false);
    expect(ctx.runtime.completedSubagents.has(ids[2]!)).toBe(true);
    expect(ctx.runtime.completedSubagents.has(ids[3]!)).toBe(true);
    expect(ctx.runtime.completedSubagents.has(ids[4]!)).toBe(true);
  });

  it("completed_log_size: 0 means no retention (belt-and-suspenders)", async () => {
    ctx = await buildParent({ completed_log_size: 0 });
    const spawnP = ctx.runtime.spawnSubagent({
      prompt: "p",
      execution_mode: "sync",
      timeout_ms: 5_000,
    });
    await waitForCount(ctx, 1);
    ctx.fake.pending[0]!.settle({ status: "completed" });
    await spawnP;
    expect(ctx.runtime.subagents.size).toBe(0);
    expect(ctx.runtime.completedSubagents.size).toBe(0);
  });

  it("destroy() clears both live and completed Maps", async () => {
    ctx = await buildParent();
    const p1 = ctx.runtime.spawnSubagent({
      prompt: "a",
      execution_mode: "sync",
      timeout_ms: 5_000,
    });
    await waitForCount(ctx, 1);
    ctx.fake.pending[0]!.settle({ status: "completed" });
    await p1;
    const p2 = ctx.runtime.spawnSubagent({
      prompt: "b",
      execution_mode: "async",
      timeout_ms: 60_000,
    });
    await p2; // async returns immediately
    await waitForCount(ctx, 2);
    expect(ctx.runtime.subagents.size).toBe(1);
    expect(ctx.runtime.completedSubagents.size).toBe(1);
    await ctx.runtime.destroy();
    expect(ctx.runtime.subagents.size).toBe(0);
    expect(ctx.runtime.completedSubagents.size).toBe(0);
  });
});
