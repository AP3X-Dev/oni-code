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
 * S12b T3b — sync-mode auto-background timer.
 *
 * Timer fires on spawn; if the subagent has not reached terminal by
 * `auto_background_after_ms`, the parent tool call returns
 * {status: "backgrounded"} + emits subagent_backgrounded + handle status
 * flips to "backgrounded". The subagent runtime itself continues — events
 * keep streaming.
 *
 * Timer is canceled when the subagent terminals first.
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

async function waitUntil(cond: () => boolean, ms = 2000): Promise<void> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (cond()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
}

describe("S12b T3b sync-mode auto-background timer", () => {
  let dir: string;
  let store: SessionStore;
  let threadId: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "oni-s12b-autobg-"));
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

  it("sync spawn with short auto_background_after_ms returns {status: 'backgrounded'} + emits subagent_backgrounded", async () => {
    const fake = makeFakeFactory();
    const emitted: RpcEvent[] = [];
    const parent = new AgentRuntime({
      compiled: NOOP_COMPILED,
      threadId,
      emit: (e) => emitted.push(e),
      settings: defaultSettings(),
      skills: [],
      sessionStore: store,
      agentIdProvider: () => "parent",
      agentRole: "root",
      subagentFactory: fake.factory,
      listParentTools: () => ["read_file"],
    });
    // Don't settle — the sync spawn must background.
    const result = await parent.spawnSubagent({
      prompt: "do a long thing",
      execution_mode: "sync",
      auto_background_after_ms: 80,
    });
    expect(result.status).toBe("backgrounded");
    // Event fired.
    expect(emitted.some((e) => e.type === "subagent_backgrounded")).toBe(true);
    // Handle is still present; subagent runtime NOT destroyed.
    const handle = parent.subagents.get(result.subagent_id);
    expect(handle).toBeDefined();
    expect(handle!.meta.status).toBe("backgrounded");
    // Cleanup.
    fake.settleNext({ status: "completed" });
    await parent.destroy();
  });

  it("subagent that terminals before timer does NOT emit subagent_backgrounded", async () => {
    const fake = makeFakeFactory();
    const emitted: RpcEvent[] = [];
    const parent = new AgentRuntime({
      compiled: NOOP_COMPILED,
      threadId,
      emit: (e) => emitted.push(e),
      settings: defaultSettings(),
      skills: [],
      sessionStore: store,
      agentIdProvider: () => "parent",
      agentRole: "root",
      subagentFactory: fake.factory,
      listParentTools: () => ["read_file"],
    });
    // Settle quickly so sync resolves before the timer fires.
    setTimeout(() => fake.settleNext({ status: "completed", summary: "fast" }), 20);
    const result = await parent.spawnSubagent({
      prompt: "fast",
      execution_mode: "sync",
      auto_background_after_ms: 500,
    });
    expect(result.status).toBe("completed");
    expect(emitted.some((e) => e.type === "subagent_backgrounded")).toBe(false);
    await parent.destroy();
  });

  it("backgrounded subagent's events keep streaming to parent after the timer fires", async () => {
    const fake = makeFakeFactory();
    const emitted: RpcEvent[] = [];
    const parent = new AgentRuntime({
      compiled: NOOP_COMPILED,
      threadId,
      emit: (e) => emitted.push(e),
      settings: defaultSettings(),
      skills: [],
      sessionStore: store,
      agentIdProvider: () => "parent",
      agentRole: "root",
      subagentFactory: fake.factory,
      listParentTools: () => ["read_file"],
    });
    const result = await parent.spawnSubagent({
      prompt: "stream me",
      execution_mode: "sync",
      auto_background_after_ms: 50,
    });
    expect(result.status).toBe("backgrounded");
    // Emit a post-background event via the subagent's runtime and confirm it
    // crosses the bridge tagged with subagent_id.
    const handle = parent.subagents.get(result.subagent_id)!;
    (handle.runtime as unknown as { deps: { emit: (e: RpcEvent) => void } }).deps.emit({
      type: "custom_post_bg",
      note: "still alive",
    } as unknown as RpcEvent);
    await waitUntil(() => emitted.some((e) => (e as RpcEvent & { type?: string }).type === "custom_post_bg"));
    const ev = emitted.find((e) => (e as RpcEvent & { type?: string }).type === "custom_post_bg") as
      | (RpcEvent & { subagent_id?: string })
      | undefined;
    expect(ev).toBeDefined();
    expect(ev!.subagent_id).toBe(result.subagent_id);
    fake.settleNext({ status: "completed" });
    await parent.destroy();
  });
});
