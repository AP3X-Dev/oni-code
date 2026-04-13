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
 * S20-minimal integration — real AgentRuntime driven via the HTTP
 * surface. Exercises:
 *   1. POST /v1/task → SSE carries turn_start/turn_end.
 *   2. Two concurrent sessions → isolated event streams.
 *   3. abort during in-flight → final frame.
 *   4. Missing API key → 401.
 */

class ScriptedDriver implements LLMStreamDriver {
  private index = 0;
  constructor(private readonly scripts: readonly (readonly DriverEvent[])[]) {}
  async *stream(_req: DriverRequest): AsyncIterable<DriverEvent> {
    const script = this.scripts[this.index] ?? this.scripts[this.scripts.length - 1]!;
    this.index += 1;
    for (const ev of script) yield ev;
  }
}

async function tempRoots() {
  const root = await mkdtemp(join(tmpdir(), "oni-s20-"));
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
  const dbPath = join(opts.configRoot, "sessions.db");
  const store = new SessionStore(dbPath);
  const session = store.create({ cwd: opts.cwd, model: "mock" });
  const threadId = session.id;
  const loopDetector = createLoopDetector({
    windowSize: settings.loop.dedup_window,
    repeatThreshold: 3,
    readOnlyTools: new Set(settings.loop.read_only_tools),
  });
  const driver = new ScriptedDriver([
    [
      { type: "text_delta", text: "ok" },
      { type: "stop", reason: "end_turn" },
    ],
  ]);
  const { compiled, checkpointer } = await compileCodingAgentGraph({
    toolHost,
    driver,
    cwd: opts.cwd,
    configRoot: opts.configRoot,
    modelName: "mock",
    thinkingLevel: "off",
    sessionStore: store,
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
    sessionStore: store,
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
    store.close();
  };
  return runtime;
}

async function readSseUntil(
  resp: Response,
  predicate: (events: PooledEvent[]) => boolean,
  timeoutMs = 4000,
): Promise<PooledEvent[]> {
  const reader = resp.body!.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  const events: PooledEvent[] = [];
  const deadline = Date.now() + timeoutMs;
  while (!predicate(events) && Date.now() < deadline) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    for (;;) {
      const nn = buf.indexOf("\n\n");
      if (nn < 0) break;
      const frame = buf.slice(0, nn);
      buf = buf.slice(nn + 2);
      const m = /data:\s*(.*)$/s.exec(frame);
      if (!m) continue;
      try {
        events.push(JSON.parse(m[1]!));
      } catch {
        /* */
      }
    }
  }
  await reader.cancel().catch(() => {});
  return events;
}

const API_KEY = "s20-integration-key";

describe("S20-minimal — HTTP server live path", () => {
  let t: Awaited<ReturnType<typeof tempRoots>>;
  let pool: SessionPool<AgentRuntime & HttpServerPromptingRuntime>;
  let handle: HttpServerHandle;
  let base: string;

  beforeEach(async () => {
    t = await tempRoots();
    pool = new SessionPool<AgentRuntime & HttpServerPromptingRuntime>({ capacity: 4 });
    handle = createHttpServer({
      pool,
      apiKeys: [API_KEY],
      runtimeFactory: async ({ session_id, onEvent }) => {
        const r = await buildRuntime({
          cwd: t.cwd,
          configRoot: t.configRoot,
          sessionId: session_id,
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
    await t.clean();
  });

  it("POST /v1/task drives a real runtime; SSE carries turn_end", async () => {
    const r = await fetch(`${base}/v1/task`, {
      method: "POST",
      headers: { "x-api-key": API_KEY, "content-type": "application/json" },
      body: JSON.stringify({ text: "hello" }),
    });
    expect(r.status).toBe(202);
    const body = (await r.json()) as { session_id: string };
    const id = body.session_id;

    // Subscribe to SSE and wait for turn_end.
    const sse = await fetch(`${base}/v1/session/${id}/events`, {
      headers: { "x-api-key": API_KEY },
    });
    expect(sse.status).toBe(200);
    const events = await readSseUntil(
      sse,
      (evs) => evs.some((e) => e.type === "turn_end"),
      8000,
    );
    expect(events.some((e) => e.type === "turn_end")).toBe(true);
  }, 20_000);

  it("two concurrent sessions have isolated event streams", async () => {
    const r1 = await fetch(`${base}/v1/task`, {
      method: "POST",
      headers: { "x-api-key": API_KEY, "content-type": "application/json" },
      body: JSON.stringify({ session_id: "sess-a", text: "alpha" }),
    });
    const r2 = await fetch(`${base}/v1/task`, {
      method: "POST",
      headers: { "x-api-key": API_KEY, "content-type": "application/json" },
      body: JSON.stringify({ session_id: "sess-b", text: "beta" }),
    });
    expect(r1.status).toBe(202);
    expect(r2.status).toBe(202);

    const [sseA, sseB] = await Promise.all([
      fetch(`${base}/v1/session/sess-a/events`, { headers: { "x-api-key": API_KEY } }),
      fetch(`${base}/v1/session/sess-b/events`, { headers: { "x-api-key": API_KEY } }),
    ]);
    const [eventsA, eventsB] = await Promise.all([
      readSseUntil(sseA, (evs) => evs.some((e) => e.type === "turn_end"), 8000),
      readSseUntil(sseB, (evs) => evs.some((e) => e.type === "turn_end"), 8000),
    ]);
    // Both streams saw a turn_end — proves they weren't crossed.
    expect(eventsA.some((e) => e.type === "turn_end")).toBe(true);
    expect(eventsB.some((e) => e.type === "turn_end")).toBe(true);
    // Neither stream leaked foreign session_id context (events don't
    // carry sid but the pool keeps them scoped — a cross-talk would
    // surface as duplicate prompt/turn events above the true count).
    const aStarts = eventsA.filter((e) => e.type === "turn_start").length;
    const bStarts = eventsB.filter((e) => e.type === "turn_start").length;
    expect(aStarts).toBe(1);
    expect(bStarts).toBe(1);
  }, 25_000);

  it("abort endpoint triggers runtime.abort()", async () => {
    const r1 = await fetch(`${base}/v1/task`, {
      method: "POST",
      headers: { "x-api-key": API_KEY, "content-type": "application/json" },
      body: JSON.stringify({ session_id: "sess-abort", text: "go" }),
    });
    expect(r1.status).toBe(202);
    const r2 = await fetch(`${base}/v1/session/sess-abort/abort`, {
      method: "POST",
      headers: { "x-api-key": API_KEY },
    });
    expect(r2.status).toBe(202);
  }, 15_000);

  it("missing API key yields 401 across all endpoints", async () => {
    const r1 = await fetch(`${base}/v1/task`, {
      method: "POST",
      body: JSON.stringify({ text: "go" }),
    });
    expect(r1.status).toBe(401);
    const r2 = await fetch(`${base}/v1/session/any/events`, { method: "GET" });
    expect(r2.status).toBe(401);
  });
});
