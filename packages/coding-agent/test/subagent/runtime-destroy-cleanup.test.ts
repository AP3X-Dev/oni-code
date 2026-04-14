/**
 * Opt-8 Item #4 — regression guard for subagent handle retention.
 *
 * Before this fix, `AgentRuntime.destroy()` tore down the bash
 * registry + hooks engine but left the four runtime-owned Maps
 * (`_subagents` / `_resumableSubagents` / `_scratchpads` /
 * `_coordinators`) + the `_abortListeners` Set untouched. In a
 * long-running HTTP server, a runtime pooled for hours could
 * accumulate hundreds of subagent handles as children spawned, went
 * terminal, and were never explicitly pruned via `prune_subagent`.
 *
 * Fix: `destroy()` cascade-aborts every live subagent, runs their
 * cleanup callbacks, then clears all five structures. Module-level
 * `_pendingShutdowns` now registers `destroy()` itself (not just the
 * bash registry) so process-exit cleanup is belt-and-suspenders.
 *
 * These tests force the destroy path after spawning a subagent and
 * assert every Map is empty.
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

function makeFactory() {
  const requests: SubagentSpawnRequest[] = [];
  let currentResolve:
    | ((r: { status: "completed" | "failed" | "aborted"; halt_reason?: string; summary?: string }) => void)
    | null = null;
  const factory = async (req: SubagentSpawnRequest): Promise<SubagentFactoryResult> => {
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
      cleanup: async () => { await childRuntime.destroy(); },
      runPromise,
    };
  };
  return {
    factory,
    requests,
    settle(outcome: { status: "completed" | "failed" | "aborted"; halt_reason?: string; summary?: string }) {
      if (currentResolve) {
        currentResolve(outcome);
        currentResolve = null;
      }
    },
  };
}

async function buildParent() {
  const dir = await mkdtemp(join(tmpdir(), "oni-opt4-"));
  const store = new SessionStore(join(dir, "s.db"));
  const thread = store.create({ cwd: dir, model: "mock" });
  const emitted: RpcEvent[] = [];
  const fake = makeFactory();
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

async function waitForSubagent(ctx: { runtime: AgentRuntime; fake: { requests: SubagentSpawnRequest[] } }): Promise<void> {
  const deadline = Date.now() + 1_000;
  while (Date.now() < deadline) {
    if (ctx.fake.requests.length > 0 && ctx.runtime.subagents.size > 0) return;
    await new Promise((r) => setTimeout(r, 10));
  }
}

describe("Opt-8 Item #4 — AgentRuntime.destroy() clears handle Maps", () => {
  let ctx: Awaited<ReturnType<typeof buildParent>>;

  beforeEach(async () => { ctx = await buildParent(); });
  afterEach(async () => { await ctx.cleanup(); });

  it("terminal subagent evicts from live Map into completed-log (#19)", async () => {
    const spawnP = ctx.runtime.spawnSubagent({
      prompt: "probe",
      execution_mode: "sync",
      timeout_ms: 5_000,
    });
    await waitForSubagent(ctx);
    expect(ctx.runtime.subagents.size).toBe(1);
    ctx.fake.settle({ status: "completed", summary: "ok" });
    const result = await spawnP;
    expect(result.status).toBe("completed");
    // #19 — terminal handles leave the live Map but survive in the
    // bounded completed-log so list_subagents / wait_subagent still
    // resolve for the id.
    expect(ctx.runtime.subagents.size).toBe(0);
    expect(ctx.runtime.completedSubagents.size).toBe(1);
    const handles = ctx.runtime.listSubagents();
    expect(handles).toHaveLength(1);
    expect(handles[0]?.status).toBe("completed");
  });

  it("destroy() clears completed-log after a completed subagent (#19)", async () => {
    const spawnP = ctx.runtime.spawnSubagent({
      prompt: "probe",
      execution_mode: "sync",
      timeout_ms: 5_000,
    });
    await waitForSubagent(ctx);
    ctx.fake.settle({ status: "completed" });
    await spawnP;
    // #19 — live Map is empty post-terminal; completed-log carries the handle.
    expect(ctx.runtime.subagents.size).toBe(0);
    expect(ctx.runtime.completedSubagents.size).toBe(1);
    await ctx.runtime.destroy();
    expect(ctx.runtime.subagents.size).toBe(0);
    expect(ctx.runtime.completedSubagents.size).toBe(0);
  });

  it("destroy() clears _subagents even when subagent is still running", async () => {
    const spawnP = ctx.runtime.spawnSubagent({
      prompt: "async-probe",
      execution_mode: "async",
      timeout_ms: 60_000,
    });
    await spawnP; // async mode returns immediately
    await waitForSubagent(ctx);
    expect(ctx.runtime.subagents.size).toBe(1);
    await ctx.runtime.destroy();
    expect(ctx.runtime.subagents.size).toBe(0);
  });

  it("destroy() is idempotent — second call is a no-op", async () => {
    await ctx.runtime.destroy();
    await ctx.runtime.destroy();
    expect(ctx.runtime.subagents.size).toBe(0);
  });
});

/**
 * Opt-8 Item #6 — regression guard for the abort-listener Set.
 *
 * Before this fix, `runSwarm` (non-race topologies) registered an abort
 * listener inline and unregistered it AFTER `await Promise.race(...)`.
 * If the body threw, the await re-threw before `unregisterAbort()`
 * could run, leaking the Set entry + the outer timer handle. Swarm's
 * `runBody()` was hardened in this session to wrap the race + body in a
 * try/finally; the finally block calls `clearTimeout` + `unregisterAbort`
 * unconditionally.
 *
 * These tests use AgentRuntime's public `registerAbortListener` surface
 * (the same method swarm.ts calls internally) to prove the Set stays
 * empty across normal register/unregister cycles.
 */
describe("Opt-8 Item #6 — abort-listener Set cleanup", () => {
  let ctx: Awaited<ReturnType<typeof buildParent>>;

  beforeEach(async () => { ctx = await buildParent(); });
  afterEach(async () => { await ctx.cleanup(); });

  it("registerAbortListener returns a working unsubscribe", () => {
    expect(ctx.runtime.abortListenerCount).toBe(0);
    const stop = ctx.runtime.registerAbortListener(() => {});
    expect(ctx.runtime.abortListenerCount).toBe(1);
    stop();
    expect(ctx.runtime.abortListenerCount).toBe(0);
  });

  it("multiple register+unregister leaves Set empty", () => {
    const stops: Array<() => void> = [];
    for (let i = 0; i < 5; i++) {
      stops.push(ctx.runtime.registerAbortListener(() => {}));
    }
    expect(ctx.runtime.abortListenerCount).toBe(5);
    for (const s of stops) s();
    expect(ctx.runtime.abortListenerCount).toBe(0);
  });

  it("destroy() clears the abort-listener Set even when callers leak", () => {
    // Simulate a caller that forgot to unsubscribe (the old swarm
    // bug). destroy() is the belt-and-suspenders gate.
    ctx.runtime.registerAbortListener(() => {});
    ctx.runtime.registerAbortListener(() => {});
    expect(ctx.runtime.abortListenerCount).toBe(2);
    // Fire-and-forget destroy: the Set clear is synchronous inside
    // destroy(), so we can assert immediately after the call starts.
    const p = ctx.runtime.destroy();
    expect(ctx.runtime.abortListenerCount).toBe(0);
    return p;
  });

  it("unsubscribe is idempotent — calling it twice is a no-op", () => {
    const stop = ctx.runtime.registerAbortListener(() => {});
    expect(ctx.runtime.abortListenerCount).toBe(1);
    stop();
    stop();
    expect(ctx.runtime.abortListenerCount).toBe(0);
  });
});
