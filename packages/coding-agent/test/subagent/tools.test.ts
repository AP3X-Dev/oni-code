import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentRuntime, type CompiledGraphLike } from "../../src/runtime.js";
import { SessionStore } from "../../src/session-store.js";
import { defaultSettings } from "../../src/defaults.js";
import { ToolHost } from "../../src/tool-host.js";
import {
  makeSpawnSubagentTool,
  makeAbortSubagentTool,
} from "../../src/tools/subagent.js";
import type {
  SubagentSpawnRequest,
  SubagentFactoryResult,
} from "../../src/subagent/spawn.js";
import type { RpcEvent } from "../../src/modes/rpc.js";
import { createRpcHandlers, type RpcContext } from "../../src/modes/rpc.js";

/**
 * S12-minimal T8m — SpawnSubagent + AbortSubagent tools and RPC commands.
 */

const NOOP: CompiledGraphLike = { async *stream() { return; } };

function makeFake() {
  const reqs: SubagentSpawnRequest[] = [];
  let resolveRun:
    | ((r: { status: "completed" | "failed" | "aborted"; halt_reason?: string; summary?: string }) => void)
    | null = null;
  const factory = async (req: SubagentSpawnRequest): Promise<SubagentFactoryResult> => {
    reqs.push(req);
    const runPromise = new Promise<{
      status: "completed" | "failed" | "aborted";
      halt_reason?: string;
      summary?: string;
    }>((resolve) => {
      resolveRun = resolve;
    });
    const r = new AgentRuntime({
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
      runtime: r,
      cleanup: async () => { await r.destroy(); },
      runPromise,
    };
  };
  return {
    factory,
    requests: reqs,
    settle: (o: { status: "completed" | "failed" | "aborted"; halt_reason?: string; summary?: string }) => {
      resolveRun?.(o);
      resolveRun = null;
    },
  };
}

async function buildBundle() {
  const dir = await mkdtemp(join(tmpdir(), "oni-s12m-tool-"));
  const store = new SessionStore(join(dir, "s.db"));
  const thread = store.create({ cwd: dir, model: "mock" });
  const emitted: RpcEvent[] = [];
  const fake = makeFake();
  const toolHost = new ToolHost();
  // Parent has these tools — the subagent's allowlist must be a subset.
  const parentTools = ["read_file", "grep_files", "write_file"];
  for (const t of parentTools) {
    toolHost.register(t, async () => ({ tool_name: t, success: true, output: "", class: "ok" }), {
      description: t,
      parameters: { type: "object", properties: {} },
    });
  }
  const runtime = new AgentRuntime({
    compiled: NOOP,
    threadId: thread.id,
    emit: (e) => emitted.push(e),
    settings: defaultSettings(),
    skills: [],
    sessionStore: store,
    agentIdProvider: () => "parent-agent",
    agentRole: "root",
    subagentFactory: fake.factory,
    listParentTools: () => toolHost.list(),
  });
  return {
    runtime,
    store,
    thread,
    emitted,
    fake,
    toolHost,
    cleanup: async () => {
      await runtime.destroy();
      store.close();
      await rm(dir, { recursive: true, force: true });
    },
  };
}

async function waitUntil(cond: () => boolean, ms = 1000): Promise<void> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (cond()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
}

describe("SpawnSubagent + AbortSubagent tools (S12-minimal T8m)", () => {
  let b: Awaited<ReturnType<typeof buildBundle>>;

  beforeEach(async () => {
    b = await buildBundle();
  });

  afterEach(async () => {
    await b.cleanup();
  });

  it("SpawnSubagent tool happy path: returns tool output with completion status + summary", async () => {
    const handler = makeSpawnSubagentTool({ runtime: () => b.runtime });
    const p = handler({
      prompt: "Investigate and summarize",
      execution_mode: "sync",
      tool_allowlist: ["read_file", "grep_files"],
      timeout_ms: 5_000,
    });
    await waitUntil(() => b.fake.requests.length > 0);
    b.fake.settle({ status: "completed", summary: "Found 3 files" });
    const result = await p;
    expect(result.tool_name).toBe("SpawnSubagent");
    expect(result.success).toBe(true);
    expect(result.output).toContain("completed");
    expect(result.output).toContain("Found 3 files");
    // Verify the request passed through narrowed tool_allowlist.
    expect(b.fake.requests[0]!.tool_allowlist).toEqual(["read_file", "grep_files"]);
  });

  it("SpawnSubagent tool surfaces EPERMISSION_ESCALATION as recoverable tool error", async () => {
    const handler = makeSpawnSubagentTool({ runtime: () => b.runtime });
    // Parent default mode is "interactive" — allow is widening.
    const result = await handler({
      prompt: "widening attempt",
      execution_mode: "sync",
      permission_mode: "allow",
      timeout_ms: 1_000,
    });
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/EPERMISSION_ESCALATION/);
    expect(result.class).toBe("recoverable");
  });

  it("AbortSubagent tool cancels a running subagent via the RPC hook", async () => {
    const abortTool = makeAbortSubagentTool({ runtime: () => b.runtime });
    const spawnP = b.runtime.spawnSubagent({
      prompt: "long work",
      execution_mode: "sync",
      timeout_ms: 60_000,
    });
    await waitUntil(() => b.runtime.subagents.size > 0);
    const subId = [...b.runtime.subagents.keys()][0]!;
    const abortResult = await abortTool({ subagent_id: subId, reason: "user_cancel" });
    expect(abortResult.success).toBe(true);
    const final = await spawnP;
    expect(final.status).toBe("aborted");
    // AbortSubagent on a stranger surfaces ESUBAGENT_NOT_FOUND.
    const missing = await abortTool({ subagent_id: "never-existed" });
    expect(missing.success).toBe(false);
    expect(missing.error).toMatch(/ESUBAGENT_NOT_FOUND/);
  });

  it("spawn_subagent + abort_subagent RPC commands route through the runtime hooks", async () => {
    // Minimal RpcContext pointing at our runtime.
    const ctx: RpcContext = {
      sessionStore: b.store,
      currentSessionId: b.thread.id,
      modelRegistry: [],
      autoCompaction: false,
      autoRetry: false,
      currentModel: null,
      currentThinking: "off",
      onSpawnSubagent: async (args) => b.runtime.spawnSubagent({
        prompt: typeof args.prompt === "string" ? args.prompt : "",
        execution_mode: "sync",
        timeout_ms: 60_000,
      }),
      onAbortSubagent: async (args) => ({ ack: await b.runtime.abortSubagent(args.subagent_id) }),
    };
    const handlers = createRpcHandlers();
    const spawnP = handlers.spawn_subagent!({ prompt: "rpc test" }, ctx) as Promise<{
      subagent_id: string;
      status: string;
    }>;
    await waitUntil(() => b.runtime.subagents.size > 0);
    b.fake.settle({ status: "completed", summary: "ok" });
    const spawned = await spawnP;
    expect(spawned.status).toBe("completed");
    // abort on an already-terminal handle still acks true (handle still in map).
    const abortP = handlers.abort_subagent!({ subagent_id: spawned.subagent_id }, ctx) as Promise<{ ack: boolean }>;
    const abort = await abortP;
    expect(abort.ack).toBe(true);
  });
});
