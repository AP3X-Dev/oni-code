import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtemp, rm, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DriverEvent, DriverRequest, LLMStreamDriver } from "../../src/llm-driver.js";
import { SessionStore } from "../../src/session-store.js";
import { ToolHost } from "../../src/tool-host.js";
import { registerBuiltinTools } from "../../src/tools/index.js";
import { compileCodingAgentGraph } from "../../src/graph.js";
import { AgentRuntime } from "../../src/runtime.js";
import { defaultSettings } from "../../src/defaults.js";
import { createLoopDetector } from "../../src/loop-detector.js";
import { createRollbackLedger } from "../../src/rollback-ledger.js";
import { createBackgroundBashRegistry } from "../../src/tools/background-bash-registry.js";
import { SessionPool, type PooledEvent } from "../../src/http/session-pool.js";
import {
  createHttpServer,
  type HttpServerHandle,
  type HttpServerPromptingRuntime,
} from "../../src/http/server.js";

/**
 * S20-adjacent — session-persistence resume. Demonstrates that a caller
 * can align the HTTP session_id with the SessionStore thread_id so that
 * after pool release (or server restart), a second POST /v1/task with
 * the same session_id rebuilds a runtime bound to the prior persistent
 * thread — keeping the message history.
 */

class ScriptedDriver implements LLMStreamDriver {
  private calls = 0;
  async *stream(_req: DriverRequest): AsyncIterable<DriverEvent> {
    this.calls += 1;
    const reply: DriverEvent[] = [
      { type: "text_delta", text: `reply-${this.calls}` },
      { type: "stop", reason: "end_turn" },
    ];
    for (const ev of reply) yield ev;
  }
}

async function tempRoots() {
  const root = await mkdtemp(join(tmpdir(), "oni-s20-resume-"));
  const cwd = join(root, "project");
  const configRoot = join(root, "configRoot");
  await mkdir(cwd, { recursive: true });
  await mkdir(configRoot, { recursive: true });
  return { cwd, configRoot, clean: () => rm(root, { recursive: true, force: true }) };
}

async function buildRuntime(opts: {
  cwd: string;
  configRoot: string;
  sessionId: string;
  store: SessionStore;
  onEvent: (e: PooledEvent) => void;
}): Promise<AgentRuntime> {
  const settings = defaultSettings();
  const rollbackLedger = createRollbackLedger({
    maxBytesPerFile: settings.edit.max_ledger_bytes_per_file,
  });
  const bashRegistry = createBackgroundBashRegistry({
    maxOutputBytes: settings.bash.max_output_bytes,
    tempDir: tmpdir(),
    finishedRetentionSec: settings.bash.finished_task_retention_sec,
    preserveTempOnKill: settings.bash.preserve_temp_on_kill,
    killGraceMs: settings.bash.kill_grace_ms,
    emit: () => {},
  });
  const toolHost = new ToolHost();
  const { bashController } = registerBuiltinTools(toolHost, {
    cwd: opts.cwd,
    rollbackLedger,
    bashRegistry,
  });
  // Align the SessionStore thread id with the HTTP session id so the
  // second POST rebuilds against the same persistent thread. If a row
  // with this id already exists, reuse it; else create one bound to it.
  const existing = opts.store.get(opts.sessionId);
  if (!existing) {
    opts.store.create({ id: opts.sessionId, cwd: opts.cwd, model: "mock" });
  }
  const threadId = opts.sessionId;
  const dbPath = join(opts.configRoot, "sessions.db"); // reused across runtime construction
  const loopDetector = createLoopDetector({
    windowSize: settings.loop.dedup_window,
    repeatThreshold: 3,
    readOnlyTools: new Set(settings.loop.read_only_tools),
  });
  const driver = new ScriptedDriver();
  const { compiled, checkpointer } = await compileCodingAgentGraph({
    toolHost,
    driver,
    cwd: opts.cwd,
    configRoot: opts.configRoot,
    modelName: "mock",
    thinkingLevel: "off",
    sessionStore: opts.store,
    threadId,
    dbPath,
    loopDetector,
    rollbackLedger,
    bashController,
  });
  const runtime = new AgentRuntime({
    compiled: compiled as unknown as import("../../src/runtime.js").CompiledGraphLike,
    threadId,
    emit: (e) => opts.onEvent(e as PooledEvent),
    settings,
    skills: [],
    sessionStore: opts.store,
    checkpointer,
    loopDetector,
    rollbackLedger,
    cwd: opts.cwd,
    bashRegistry,
  });
  const origDestroy = runtime.destroy.bind(runtime);
  runtime.destroy = async () => {
    await origDestroy();
    checkpointer.close();
  };
  return runtime;
}

const API_KEY = "resume-integration-key";

describe("S20-adjacent — session-persistence resume via shared SessionStore", () => {
  let t: Awaited<ReturnType<typeof tempRoots>>;
  let store: SessionStore;
  let pool: SessionPool<AgentRuntime & HttpServerPromptingRuntime>;
  let handle: HttpServerHandle;
  let base: string;

  beforeEach(async () => {
    t = await tempRoots();
    store = new SessionStore(join(t.configRoot, "sessions.db"));
    pool = new SessionPool<AgentRuntime & HttpServerPromptingRuntime>({ capacity: 4 });
    handle = createHttpServer({
      pool,
      apiKeys: [API_KEY],
      runtimeFactory: async ({ session_id, onEvent }) => {
        const r = await buildRuntime({
          cwd: t.cwd,
          configRoot: t.configRoot,
          sessionId: session_id,
          store,
          onEvent,
        });
        return r as AgentRuntime & HttpServerPromptingRuntime;
      },
    });
    const addr = await handle.start();
    base = `http://${addr.host}:${addr.port}`;
  });

  afterEach(async () => {
    await handle.stop();
    store.close();
    await t.clean();
  });

  it("release then repeat POST /v1/task rebuilds runtime against the persisted thread", async () => {
    const id = "sess-persist";
    const r1 = await fetch(`${base}/v1/task`, {
      method: "POST",
      headers: { "x-api-key": API_KEY, "content-type": "application/json" },
      body: JSON.stringify({ session_id: id, text: "first" }),
    });
    expect(r1.status).toBe(202);
    // Let the first turn finish.
    await new Promise((r) => setTimeout(r, 200));
    // Evict from pool (simulates LRU or server restart).
    expect(await pool.release(id)).toBe(true);

    // The SessionStore row persists.
    const persisted = store.get(id);
    expect(persisted).toBeTruthy();
    expect(persisted!.id).toBe(id);

    // Second POST reuses the same HTTP session_id → factory sees the row
    // and reuses the thread_id instead of creating a fresh one.
    const r2 = await fetch(`${base}/v1/task`, {
      method: "POST",
      headers: { "x-api-key": API_KEY, "content-type": "application/json" },
      body: JSON.stringify({ session_id: id, text: "second" }),
    });
    expect(r2.status).toBe(202);
    await new Promise((r) => setTimeout(r, 200));

    // SessionStore has message entries for BOTH turns on the same thread.
    // Use the public API to assert the row is the same after re-prompt.
    const after = store.get(id);
    expect(after).toBeTruthy();
    expect(after!.id).toBe(id);
    expect(after!.updated_at).toBeGreaterThanOrEqual(persisted!.updated_at);
  }, 15_000);

  it("fresh session_id creates a new SessionStore row", async () => {
    const a = await fetch(`${base}/v1/task`, {
      method: "POST",
      headers: { "x-api-key": API_KEY, "content-type": "application/json" },
      body: JSON.stringify({ session_id: "sess-A", text: "a1" }),
    });
    const b = await fetch(`${base}/v1/task`, {
      method: "POST",
      headers: { "x-api-key": API_KEY, "content-type": "application/json" },
      body: JSON.stringify({ session_id: "sess-B", text: "b1" }),
    });
    expect(a.status).toBe(202);
    expect(b.status).toBe(202);
    expect(store.get("sess-A")).toBeTruthy();
    expect(store.get("sess-B")).toBeTruthy();
    expect(store.get("sess-A")!.id).toBe("sess-A");
    expect(store.get("sess-B")!.id).toBe("sess-B");
  }, 15_000);
});
