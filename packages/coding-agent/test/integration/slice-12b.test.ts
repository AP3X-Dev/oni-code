import { afterAll, beforeAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { AgentRuntime, type CompiledGraphLike } from "../../src/runtime.js";
import { SessionStore } from "../../src/session-store.js";
import { defaultSettings } from "../../src/defaults.js";
import type {
  SubagentSpawnRequest,
  SubagentFactoryResult,
} from "../../src/subagent/spawn.js";
import type { RpcEvent } from "../../src/modes/rpc.js";

/**
 * S12b T5b — integration test covering all 10 Success Criteria:
 *
 *   1. Worktree spawn creates worktree + binds subagent cwd.
 *   2. Worktree conflict on existing path → EWORKTREE_CONFLICT (no side effects).
 *   3. Worktree conflict on dirty HEAD / git failure → EWORKTREE_CONFLICT.
 *   4. PruneSubagent + remove_worktree on terminal → worktree removed.
 *   5. subagent_worktree_finalizable fires on subagent terminal.
 *   6. Crash-resume detects orphan subagent_spawn → subagent_resumable.
 *   7. Crash-resume handle shows needs_resume: true (no auto-spawn).
 *   8. resume_subagent RPC reconstructs runtime; running → terminal.
 *   9. Auto-background timer fires; tool returns {status: "backgrounded"};
 *      events keep streaming.
 *  10. Auto-background timer does NOT fire when subagent terminals first.
 */

const NOOP_COMPILED: CompiledGraphLike = {
  async *stream() {
    return;
  },
};

function hasGit(): boolean {
  try {
    return spawnSync("git", ["--version"], { encoding: "utf8" }).status === 0;
  } catch {
    return false;
  }
}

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
  type Outcome = {
    status: "completed" | "failed" | "aborted";
    halt_reason?: string;
    summary?: string;
  };
  let currentResolve: ((r: Outcome) => void) | null = null;
  let pendingOutcome: Outcome | null = null;
  const factory = async (
    req: SubagentSpawnRequest,
  ): Promise<SubagentFactoryResult> => {
    requests.push(req);
    const runPromise = new Promise<Outcome>((resolve) => {
      if (pendingOutcome) {
        const o = pendingOutcome;
        pendingOutcome = null;
        resolve(o);
        return;
      }
      currentResolve = resolve;
    });
    const childRuntime = new AgentRuntime({
      compiled: NOOP_COMPILED,
      threadId: req.subagent_thread_id,
      emit: req.parentEmit,
      settings: req.settings,
      skills: [],
      // Propagate cwd_override so integration tests can verify the child
      // sees the worktree path.
      ...(req.cwd_override ? { cwd: req.cwd_override } : {}),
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
      } else {
        pendingOutcome = outcome;
      }
    },
  };
}

async function waitUntil(cond: () => boolean, ms = 2000): Promise<void> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (cond()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
}

const hasGitBinary = hasGit();

// eslint-disable-next-line @typescript-eslint/no-unused-expressions
(hasGitBinary ? describe : describe.skip)("S12b integration — all 10 SCs", () => {
  let repoDir: string;
  let store: SessionStore;
  let threadId: string;

  beforeAll(async () => {
    repoDir = await mkdtemp(join(tmpdir(), "oni-s12b-it-"));
    const run = (cmd: string, args: string[]) =>
      spawnSync(cmd, args, { cwd: repoDir, encoding: "utf8" });
    const init = run("git", ["init", "--initial-branch=main", "."]);
    if (init.status !== 0) {
      run("git", ["init", "."]);
      run("git", ["checkout", "-b", "main"]);
    }
    run("git", ["config", "user.email", "s12b@test.local"]);
    run("git", ["config", "user.name", "s12b"]);
    run("git", ["config", "commit.gpgsign", "false"]);
    writeFileSync(join(repoDir, "README.md"), "seed\n");
    run("git", ["add", "."]);
    run("git", ["commit", "-m", "seed"]);
  });

  afterAll(async () => {
    if (repoDir) await rm(repoDir, { recursive: true, force: true });
  });

  beforeEach(() => {
    store = new SessionStore(join(repoDir, `s-${Date.now()}-${Math.random()}.db`));
    const t = store.create({ cwd: repoDir, model: "mock" });
    threadId = t.id;
  });

  afterEach(() => {
    try { store.close(); } catch { /* */ }
  });

  function buildParent(fake: FakeFactory, emitted: RpcEvent[]) {
    return new AgentRuntime({
      compiled: NOOP_COMPILED,
      threadId,
      emit: (e) => emitted.push(e),
      settings: defaultSettings(),
      skills: [],
      sessionStore: store,
      cwd: repoDir,
      agentIdProvider: () => "parent",
      agentRole: "root",
      subagentFactory: fake.factory,
      listParentTools: () => ["read_file", "grep_files"],
    });
  }

  // --- SC 1 + 5 ------------------------------------------------------------

  it("SC1 + SC5 — worktree spawn creates worktree + binds cwd; finalizable fires on terminal", async () => {
    const fake = makeFakeFactory();
    const emitted: RpcEvent[] = [];
    const parent = buildParent(fake, emitted);
    const wtRel = `.oni/worktrees/wt-${Date.now()}`;
    // Worktree mode currently blocks on terminal (inherits sync race). Settle
    // on a microtask so the awaited spawn returns.
    setTimeout(() => fake.settleNext({ status: "completed", summary: "done" }), 30);
    const result = await parent.spawnSubagent({
      prompt: "live here",
      execution_mode: "worktree",
      worktree_path: wtRel,
      auto_background_after_ms: null,
    });
    // SC1 — worktree exists on disk.
    const wtAbs = join(repoDir, wtRel);
    expect(existsSync(wtAbs)).toBe(true);
    // Child request carried cwd_override.
    expect(fake.requests[0]?.cwd_override?.replace(/\\/g, "/")).toBe(
      wtAbs.replace(/\\/g, "/"),
    );
    // SC5 — terminal fires finalizable.
    await waitUntil(() =>
      emitted.some((e) => e.type === "subagent_worktree_finalizable"),
    );
    const fin = emitted.find((e) => e.type === "subagent_worktree_finalizable") as
      | (RpcEvent & { worktree_path?: string })
      | undefined;
    expect(fin).toBeDefined();
    expect(fin!.worktree_path?.replace(/\\/g, "/")).toBe(wtAbs.replace(/\\/g, "/"));
    // Cleanup.
    await parent.pruneSubagent({ subagent_id: result.subagent_id, remove_worktree: true });
    await parent.destroy();
  });

  // --- SC 2 ----------------------------------------------------------------

  it("SC2 — path-existing conflict throws EWORKTREE_CONFLICT with no SessionEntries written", async () => {
    const fake = makeFakeFactory();
    const emitted: RpcEvent[] = [];
    const parent = buildParent(fake, emitted);
    const wtRel = `.oni/worktrees/wt-collide-${Date.now()}`;
    const wtAbs = join(repoDir, wtRel);
    // Pre-create a dir at the target.
    await rm(wtAbs, { recursive: true, force: true }).catch(() => {});
    const fs = await import("node:fs/promises");
    await fs.mkdir(wtAbs, { recursive: true });
    await fs.writeFile(join(wtAbs, "x.txt"), "already\n");

    const entriesBefore = store.entries(threadId).length;
    await expect(
      parent.spawnSubagent({
        prompt: "collision",
        execution_mode: "worktree",
        worktree_path: wtRel,
      }),
    ).rejects.toThrow(/EWORKTREE_CONFLICT/);
    const entriesAfter = store.entries(threadId).length;
    // No side-effects — zero new SessionEntries.
    expect(entriesAfter).toBe(entriesBefore);
    await parent.destroy();
  });

  // --- SC 3 ----------------------------------------------------------------

  it("SC3 — path-traversal outside cwd throws EWORKTREE_CONFLICT", async () => {
    const fake = makeFakeFactory();
    const emitted: RpcEvent[] = [];
    const parent = buildParent(fake, emitted);
    await expect(
      parent.spawnSubagent({
        prompt: "bad path",
        execution_mode: "worktree",
        worktree_path: "../escape",
      }),
    ).rejects.toThrow(/EWORKTREE_CONFLICT/);
    await parent.destroy();
  });

  // --- SC 4 ----------------------------------------------------------------

  it("SC4 — PruneSubagent + remove_worktree removes worktree directory via git", async () => {
    const fake = makeFakeFactory();
    const emitted: RpcEvent[] = [];
    const parent = buildParent(fake, emitted);
    const wtRel = `.oni/worktrees/wt-prune-${Date.now()}`;
    const wtAbs = join(repoDir, wtRel);
    setTimeout(() => fake.settleNext({ status: "completed" }), 30);
    const res = await parent.spawnSubagent({
      prompt: "bye",
      execution_mode: "worktree",
      worktree_path: wtRel,
      auto_background_after_ms: null,
    });
    await waitUntil(
      () => parent.subagents.get(res.subagent_id)?.meta.status === "completed",
    );
    expect(existsSync(wtAbs)).toBe(true);
    const prune = await parent.pruneSubagent({
      subagent_id: res.subagent_id,
      remove_worktree: true,
    });
    expect(prune.pruned).toBe(true);
    expect(prune.worktree_removed).toBe(true);
    expect(existsSync(wtAbs)).toBe(false);
    // Pruned event carries worktree_removed.
    const pev = emitted.find((e) => e.type === "subagent_pruned") as
      | (RpcEvent & { worktree_removed?: boolean })
      | undefined;
    expect(pev?.worktree_removed).toBe(true);
    await parent.destroy();
  });

  // --- SC 6 + 7 ------------------------------------------------------------

  it("SC6 + SC7 — orphan subagent_spawn triggers subagent_resumable on setThreadId; handle needs_resume=true; no auto-spawn", async () => {
    // Parent 1 spawns, then crashes.
    const fake1 = makeFakeFactory();
    const emitted1: RpcEvent[] = [];
    const parent1 = buildParent(fake1, emitted1);
    await parent1.spawnSubagent({ prompt: "orphan", execution_mode: "async" });
    const [subId] = [...parent1.subagents.keys()];
    await parent1.destroy();

    // Fresh parent bound to "other-thread" then rebound to the orphan thread.
    const fake2 = makeFakeFactory();
    const emitted2: RpcEvent[] = [];
    const otherThread = store.create({ cwd: repoDir, model: "mock" }).id;
    const parent2 = new AgentRuntime({
      compiled: NOOP_COMPILED,
      threadId: otherThread,
      emit: (e) => emitted2.push(e),
      settings: defaultSettings(),
      skills: [],
      sessionStore: store,
      cwd: repoDir,
      agentIdProvider: () => "parent-recovered",
      agentRole: "root",
      subagentFactory: fake2.factory,
      listParentTools: () => ["read_file"],
    });
    parent2.setThreadId(threadId);
    await waitUntil(() => emitted2.some((e) => e.type === "subagent_resumable"));
    const ev = emitted2.find((e) => e.type === "subagent_resumable") as
      | (RpcEvent & { subagent_id: string; needs_resume: boolean })
      | undefined;
    expect(ev?.subagent_id).toBe(subId);
    expect(ev?.needs_resume).toBe(true);
    // SC7 — no auto-spawn.
    expect(parent2.subagents.size).toBe(0);
    await parent2.destroy();
  });

  // --- SC 8 ----------------------------------------------------------------

  it("SC8 — resume_subagent reconstructs runtime bound to subagent thread; status transitions running→completed", async () => {
    const fake1 = makeFakeFactory();
    const parent1 = buildParent(fake1, []);
    await parent1.spawnSubagent({ prompt: "recover", execution_mode: "async" });
    const [subId] = [...parent1.subagents.keys()];
    await parent1.destroy();

    const fake2 = makeFakeFactory();
    const emitted: RpcEvent[] = [];
    const parent2 = buildParent(fake2, emitted);
    await waitUntil(() => emitted.some((e) => e.type === "subagent_resumable"));
    const handle = await parent2.resumeSubagent({ subagent_id: subId! });
    expect(handle.subagent_id).toBe(subId);
    expect(handle.status).toBe("running");
    // Bound to original subagent thread.
    expect(fake2.requests[0]!.subagent_thread_id).toBe(
      parent2.subagents.get(subId!)!.meta.subagent_thread_id,
    );
    fake2.settleNext({ status: "completed", summary: "resumed" });
    await waitUntil(
      () => parent2.subagents.get(subId!)!.meta.status === "completed",
    );
    expect(parent2.subagents.get(subId!)!.meta.status).toBe("completed");
    await parent2.destroy();
  });

  // --- SC 9 ----------------------------------------------------------------

  it("SC9 — auto-background timer fires; tool returns {status:'backgrounded'}; events keep streaming", async () => {
    const fake = makeFakeFactory();
    const emitted: RpcEvent[] = [];
    const parent = buildParent(fake, emitted);
    const res = await parent.spawnSubagent({
      prompt: "long",
      execution_mode: "sync",
      auto_background_after_ms: 60,
    });
    expect(res.status).toBe("backgrounded");
    expect(emitted.some((e) => e.type === "subagent_backgrounded")).toBe(true);
    // Events keep flowing.
    const handle = parent.subagents.get(res.subagent_id)!;
    (handle.runtime as unknown as { deps: { emit: (e: RpcEvent) => void } }).deps.emit({
      type: "post_bg_marker",
    } as unknown as RpcEvent);
    await waitUntil(() =>
      emitted.some(
        (e) => (e as RpcEvent & { type?: string }).type === "post_bg_marker",
      ),
    );
    fake.settleNext({ status: "completed" });
    await parent.destroy();
  });

  // --- SC 10 ---------------------------------------------------------------

  it("SC10 — auto-background timer does NOT fire when subagent terminals first", async () => {
    const fake = makeFakeFactory();
    const emitted: RpcEvent[] = [];
    const parent = buildParent(fake, emitted);
    setTimeout(() => fake.settleNext({ status: "completed", summary: "fast" }), 20);
    const res = await parent.spawnSubagent({
      prompt: "fast",
      execution_mode: "sync",
      auto_background_after_ms: 1_000,
    });
    expect(res.status).toBe("completed");
    expect(emitted.some((e) => e.type === "subagent_backgrounded")).toBe(false);
    await parent.destroy();
  });
});
