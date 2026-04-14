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
 * S12-minimal T6m — runtime surface tests. Exercises:
 *   - spawnSubagent happy path (sync completion).
 *   - abortSubagent propagates to registered handle.
 *   - parent.abort() cascades to every direct subagent.
 *   - _walkLineage returns correct chain from SessionStore CTE.
 *
 * Uses a fake factory that synthesizes a subagent AgentRuntime with a
 * stubbed CompiledGraphLike — the runtime is real (so abort/destroy
 * semantics are exercised) but its graph.stream does not actually run.
 */

// Minimal compiled graph that emits nothing — used only so that
// `runtime.prompt()` wouldn't blow up in an integration-ish test. We
// never call prompt() here.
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
  /** Resolves once factory was called at least once with the request. */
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

/**
 * Poll until the parent's _subagents map has at least one entry OR a 1s
 * budget elapses. spawnSubagent's dynamic-import of spawn.ts / event-bridge.ts
 * resolves across several event-loop ticks on first call.
 */
async function waitForSubagent(
  ctx: { runtime: AgentRuntime; fake: FakeFactory },
  timeoutMs = 1000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (ctx.fake.requests.length > 0 && ctx.runtime.subagents.size > 0) return;
    await new Promise((r) => setTimeout(r, 10));
  }
}

async function buildParent() {
  const dir = await mkdtemp(join(tmpdir(), "oni-s12m-"));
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
    listParentTools: () => ["read_file", "grep_files", "write_file", "bash"],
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

describe("AgentRuntime subagent surface (S12-minimal T6m)", () => {
  let ctx: Awaited<ReturnType<typeof buildParent>>;

  beforeEach(async () => {
    ctx = await buildParent();
  });

  afterEach(async () => {
    await ctx.cleanup();
  });

  it("spawnSubagent persists thread_create + subagent_spawn + subagent_end; registers handle; resolves on completion", async () => {
    const spawnPromise = ctx.runtime.spawnSubagent({
      prompt: "investigate",
      execution_mode: "sync",
      timeout_ms: 5_000,
    });
    await waitForSubagent(ctx);
    expect(ctx.fake.requests.length).toBe(1);
    expect(ctx.runtime.subagents.size).toBe(1);
    // Now settle the child as completed.
    ctx.fake.settleNext({ status: "completed", summary: "done" });
    const result = await spawnPromise;
    expect(result.status).toBe("completed");
    expect(result.summary).toBe("done");

    const entries = ctx.store.entries(ctx.thread.id);
    const kinds = entries.map((e) => e.kind);
    expect(kinds).toContain("thread_create");
    expect(kinds).toContain("subagent_spawn");
    expect(kinds).toContain("subagent_end");

    const spawnedEvt = ctx.emitted.find((e) => e.type === "subagent_spawned");
    expect(spawnedEvt).toBeDefined();
    const endEvt = ctx.emitted.find((e) => e.type === "subagent_end");
    expect(endEvt).toBeDefined();
  });

  it("rejects widening permission_mode with EPERMISSION_ESCALATION", async () => {
    // Parent interactive → child allow is widening.
    await expect(
      ctx.runtime.spawnSubagent({
        prompt: "go",
        execution_mode: "sync",
        permission_mode: "allow",
        timeout_ms: 1_000,
      }),
    ).rejects.toThrow(/EPERMISSION_ESCALATION/);
    // No handle registered, no SessionEntries written.
    expect(ctx.runtime.subagents.size).toBe(0);
    const entries = ctx.store.entries(ctx.thread.id);
    expect(entries.some((e) => e.kind === "subagent_spawn")).toBe(false);
  });

  it("rejects tool escalation with EAGENT_TOOLS_ESCALATION", async () => {
    await expect(
      ctx.runtime.spawnSubagent({
        prompt: "go",
        execution_mode: "sync",
        tool_allowlist: ["read_file", "unknown_tool"],
        timeout_ms: 1_000,
      }),
    ).rejects.toThrow(/EAGENT_TOOLS_ESCALATION/);
    expect(ctx.runtime.subagents.size).toBe(0);
  });

  it("worktree execution_mode without worktree_path returns EWORKTREE_PATH_REQUIRED", async () => {
    await expect(
      ctx.runtime.spawnSubagent({
        prompt: "go",
        execution_mode: "worktree",
        timeout_ms: 1_000,
      }),
    ).rejects.toThrow(/EWORKTREE_PATH_REQUIRED/);
  });

  // S12-extended T1e — async spawn tests.
  it("async spawn returns {status: running} without awaiting turn_end", async () => {
    const before = Date.now();
    const result = await ctx.runtime.spawnSubagent({
      prompt: "async-go",
      execution_mode: "async",
      timeout_ms: 60_000,
    });
    const elapsed = Date.now() - before;
    expect(result.status).toBe("running");
    expect(result.subagent_id).toMatch(/[0-9a-f-]{36}/);
    // Must return well under the sync timeout budget — proves we did not await.
    expect(elapsed).toBeLessThan(2_000);
    // Handle registered on parent.
    expect(ctx.runtime.subagents.size).toBe(1);
    // No subagent_end yet (factory has not settled).
    expect(ctx.emitted.find((e) => e.type === "subagent_end")).toBeUndefined();
    // Clean up so afterEach's destroy doesn't hang on the unresolved factory.
    ctx.fake.settleNext({ status: "completed", summary: "async done" });
  });

  it("async spawn's subagent transitions to terminal in background", async () => {
    const result = await ctx.runtime.spawnSubagent({
      prompt: "async-go",
      execution_mode: "async",
      timeout_ms: 60_000,
    });
    expect(result.status).toBe("running");
    // Settle the factory → runtime should transition the handle.
    ctx.fake.settleNext({ status: "completed", summary: "done" });
    // #19 — terminal handle moves to completed-log. Poll either Map.
    const deadline = Date.now() + 2_000;
    while (Date.now() < deadline) {
      const h =
        ctx.runtime.subagents.get(result.subagent_id)
        ?? ctx.runtime.completedSubagents.get(result.subagent_id);
      if (h?.meta.status === "completed") break;
      await new Promise((r) => setTimeout(r, 10));
    }
    const finalHandle =
      ctx.runtime.subagents.get(result.subagent_id)
      ?? ctx.runtime.completedSubagents.get(result.subagent_id);
    expect(finalHandle?.meta.status).toBe("completed");
    expect(ctx.emitted.find((e) => e.type === "subagent_end")).toBeDefined();
  });

  it("async spawn still persists thread_create + subagent_spawn entries", async () => {
    const result = await ctx.runtime.spawnSubagent({
      prompt: "async-persist",
      execution_mode: "async",
      timeout_ms: 60_000,
    });
    expect(result.status).toBe("running");
    const entries = ctx.store.entries(ctx.thread.id);
    const kinds = entries.map((e) => e.kind);
    expect(kinds).toContain("thread_create");
    expect(kinds).toContain("subagent_spawn");
    // subagent_end NOT yet written — async still running.
    expect(kinds).not.toContain("subagent_end");
    ctx.fake.settleNext({ status: "completed" });
  });

  it("abortSubagent + parent.abort() cascade transition handle to 'aborted'", async () => {
    const spawnPromise = ctx.runtime.spawnSubagent({
      prompt: "busy",
      execution_mode: "sync",
      timeout_ms: 60_000,
    });
    await waitForSubagent(ctx);
    const [subagentId] = ctx.runtime.subagents.keys();
    expect(subagentId).toBeDefined();
    const aborted = await ctx.runtime.abortSubagent(subagentId!);
    expect(aborted).toBe(true);
    const result = await spawnPromise;
    expect(result.status).toBe("aborted");
    // #19 — terminal handle moves to completed-log after abort.
    const aHandle =
      ctx.runtime.subagents.get(subagentId!)
      ?? ctx.runtime.completedSubagents.get(subagentId!);
    expect(aHandle?.meta.status).toBe("aborted");

    // abort_subagent on a stranger returns false.
    const strangerAborted = await ctx.runtime.abortSubagent("does-not-exist");
    expect(strangerAborted).toBe(false);
  });

  it("parent abort() triggers subagent abort via _walkLineage handles", async () => {
    const spawnPromise = ctx.runtime.spawnSubagent({
      prompt: "long",
      execution_mode: "sync",
      timeout_ms: 60_000,
    });
    await waitForSubagent(ctx);
    ctx.runtime.abort();
    const result = await spawnPromise;
    expect(result.status).toBe("aborted");
  });

  it("_walkLineage returns [self, child] after a spawn is persisted", async () => {
    const spawnPromise = ctx.runtime.spawnSubagent({
      prompt: "go",
      execution_mode: "sync",
      timeout_ms: 5_000,
    });
    await waitForSubagent(ctx);
    const lineage = ctx.runtime._walkLineage();
    expect(lineage[0]).toBe("parent-agent");
    // child id is the subagent_id recorded in the store.
    const sub = [...ctx.runtime.subagents.keys()][0]!;
    expect(lineage).toContain(sub);
    ctx.fake.settleNext({ status: "completed" });
    await spawnPromise;
  });

  it("ESUBAGENT_CAP raised when concurrent children hit max_concurrent_direct", async () => {
    const s = defaultSettings();
    s.subagent.max_concurrent_direct = 1;
    // Rebuild with cap 1.
    const { runtime, cleanup, fake } = await (async () => {
      const dir = await mkdtemp(join(tmpdir(), "oni-s12m-cap-"));
      const store = new SessionStore(join(dir, "s.db"));
      const thread = store.create({ cwd: dir, model: "mock" });
      const fakeF = makeFakeFactory();
      const r = new AgentRuntime({
        compiled: NOOP_COMPILED,
        threadId: thread.id,
        emit: () => {},
        settings: s,
        skills: [],
        sessionStore: store,
        agentIdProvider: () => "p",
        agentRole: "root",
        subagentFactory: fakeF.factory,
        listParentTools: () => ["read_file"],
      });
      return {
        runtime: r,
        fake: fakeF,
        cleanup: async () => {
          await r.destroy();
          store.close();
          await rm(dir, { recursive: true, force: true });
        },
      };
    })();
    try {
      void runtime.spawnSubagent({
        prompt: "first",
        execution_mode: "sync",
        timeout_ms: 60_000,
      });
      await waitForSubagent({ runtime, fake });
      await expect(
        runtime.spawnSubagent({
          prompt: "second",
          execution_mode: "sync",
          timeout_ms: 1_000,
        }),
      ).rejects.toThrow(/ESUBAGENT_CAP/);
    } finally {
      await cleanup();
    }
  });
});
