import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtemp, rm, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createConnection, type Socket } from "node:net";
import { randomBytes } from "node:crypto";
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
import { WsConnection } from "../../src/http/websocket.js";

/**
 * Slice B integration — real AgentRuntime driven via the WebSocket
 * upgrade endpoint. The handwritten client uses our own WsConnection
 * with `mask: true` so we exercise both sides of the framer.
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
  const root = await mkdtemp(join(tmpdir(), "oni-sB-"));
  const cwd = join(root, "project");
  const configRoot = join(root, "configRoot");
  await mkdir(cwd, { recursive: true });
  await mkdir(configRoot, { recursive: true });
  return { cwd, configRoot, clean: () => rm(root, { recursive: true, force: true }) };
}

async function buildRuntime(opts: {
  cwd: string;
  configRoot: string;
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

interface WsHandshakeOpts {
  host: string;
  port: number;
  path: string;
  apiKey?: string;
}

interface WsHandshakeResult {
  status: number;
  conn: WsConnection | null;
  socket: Socket;
  headers: Record<string, string>;
}

/**
 * Open a TCP connection and perform the RFC 6455 handshake by hand.
 * Resolves with the parsed status line plus a WsConnection (client
 * mask: true) on 101, or just the status when the server rejected.
 */
function wsHandshake(opts: WsHandshakeOpts): Promise<WsHandshakeResult> {
  return new Promise((resolve, reject) => {
    const socket = createConnection({ host: opts.host, port: opts.port });
    socket.once("error", reject);
    const wsKey = randomBytes(16).toString("base64");
    const lines = [
      `GET ${opts.path} HTTP/1.1`,
      `Host: ${opts.host}:${opts.port}`,
      "Upgrade: websocket",
      "Connection: Upgrade",
      `Sec-WebSocket-Key: ${wsKey}`,
      "Sec-WebSocket-Version: 13",
    ];
    if (opts.apiKey) lines.push(`X-Api-Key: ${opts.apiKey}`);
    lines.push("", "");

    let buf = Buffer.alloc(0);
    let consumedHeaders = false;

    const onData = (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      if (consumedHeaders) return;
      const headerEnd = buf.indexOf("\r\n\r\n");
      if (headerEnd < 0) return;
      consumedHeaders = true;
      const head = buf.subarray(0, headerEnd).toString("utf8");
      const remainder = buf.subarray(headerEnd + 4);
      socket.off("data", onData);
      const headerLines = head.split("\r\n");
      const statusLine = headerLines[0] ?? "";
      const m = /^HTTP\/1\.1\s+(\d+)/.exec(statusLine);
      const status = m ? Number(m[1]) : 0;
      const headers: Record<string, string> = {};
      for (let i = 1; i < headerLines.length; i++) {
        const ln = headerLines[i]!;
        const idx = ln.indexOf(":");
        if (idx < 0) continue;
        headers[ln.slice(0, idx).trim().toLowerCase()] = ln.slice(idx + 1).trim();
      }
      if (status !== 101) {
        socket.destroy();
        resolve({ status, conn: null, socket, headers });
        return;
      }
      const conn = new WsConnection(socket, { mask: true });
      // Forward any post-header bytes already buffered through the parser.
      if (remainder.length > 0) (socket as unknown as { emit: (e: string, c: Buffer) => void }).emit("data", remainder);
      resolve({ status, conn, socket, headers });
    };
    socket.on("data", onData);
    socket.write(lines.join("\r\n"));
  });
}

const API_KEY = "sB-integration-key";
const SESSION_ID = "sess-ws";

describe("Slice B — WebSocket transport live path", () => {
  let t: Awaited<ReturnType<typeof tempRoots>>;
  let pool: SessionPool<AgentRuntime & HttpServerPromptingRuntime>;
  let handle: HttpServerHandle;
  let host: string;
  let port: number;

  beforeEach(async () => {
    t = await tempRoots();
    pool = new SessionPool<AgentRuntime & HttpServerPromptingRuntime>({ capacity: 4 });
    handle = createHttpServer({
      pool,
      apiKeys: [
        { key: API_KEY, scope: "all" },
        { key: "sB-own-key", scope: "own" },
        { key: "sB-rate-key", scope: "all", rate: { capacity: 1, refillPerSec: 0 } },
      ],
      runtimeFactory: async ({ onEvent }) => {
        const r = await buildRuntime({
          cwd: t.cwd,
          configRoot: t.configRoot,
          onEvent,
        });
        return r as AgentRuntime & HttpServerPromptingRuntime;
      },
    });
    const addr = await handle.start();
    host = addr.host;
    port = addr.port;
  });

  afterEach(async () => {
    await handle.stop();
    await t.clean();
  });

  /** Create a session via REST so the WS endpoint has something to attach to. */
  async function createSession(sessionId = SESSION_ID, key = API_KEY): Promise<void> {
    const r = await fetch(`http://${host}:${port}/v1/task`, {
      method: "POST",
      headers: { "x-api-key": key, "content-type": "application/json" },
      body: JSON.stringify({ session_id: sessionId, text: "init" }),
    });
    expect(r.status).toBe(202);
  }

  function waitFor<T>(getter: () => T | undefined, timeoutMs = 5000): Promise<T> {
    return new Promise((resolve, reject) => {
      const deadline = Date.now() + timeoutMs;
      const tick = () => {
        const v = getter();
        if (v !== undefined) return resolve(v);
        if (Date.now() > deadline) return reject(new Error("waitFor timeout"));
        setTimeout(tick, 10);
      };
      tick();
    });
  }

  it("SC-1 + SC-3: upgrade succeeds with valid key; outbound frames carry pooled events", async () => {
    await createSession();
    const result = await wsHandshake({
      host,
      port,
      path: `/v1/session/${SESSION_ID}/ws`,
      apiKey: API_KEY,
    });
    expect(result.status).toBe(101);
    expect(result.headers["upgrade"]?.toLowerCase()).toBe("websocket");
    expect(result.headers["sec-websocket-accept"]).toMatch(/^[A-Za-z0-9+/=]+$/);
    const conn = result.conn!;
    const events: PooledEvent[] = [];
    conn.onMessage((text) => events.push(JSON.parse(text) as PooledEvent));
    const turnEnd = await waitFor(
      () => events.find((e) => e.type === "turn_end"),
      8000,
    );
    expect(turnEnd).toBeTruthy();
    conn.close(1000, "test");
  }, 15_000);

  it("SC-1 fail: missing API key rejects upgrade with 401, no protocol switch", async () => {
    await createSession();
    const result = await wsHandshake({
      host,
      port,
      path: `/v1/session/${SESSION_ID}/ws`,
    });
    expect(result.status).toBe(401);
    expect(result.conn).toBeNull();
  }, 5000);

  it("SC-2: inbound prompt frame fires runtime.prompt; client sees turn_end", async () => {
    const sid = "sess-ws-prompt";
    await createSession(sid);
    // Wait for the initial turn from createSession to drain so we don't
    // race the second prompt against the first one's emissions.
    const initial = await wsHandshake({
      host,
      port,
      path: `/v1/session/${sid}/ws`,
      apiKey: API_KEY,
    });
    const initialEvents: PooledEvent[] = [];
    initial.conn!.onMessage((t) => initialEvents.push(JSON.parse(t) as PooledEvent));
    await waitFor(() => initialEvents.find((e) => e.type === "turn_end"), 8000);
    initial.conn!.close();
    initial.socket.destroy();

    const second = await wsHandshake({
      host,
      port,
      path: `/v1/session/${sid}/ws`,
      apiKey: API_KEY,
    });
    expect(second.status).toBe(101);
    const evs: PooledEvent[] = [];
    second.conn!.onMessage((t) => evs.push(JSON.parse(t) as PooledEvent));
    second.conn!.send(JSON.stringify({ type: "prompt", text: "round-2" }));
    const turnEnd = await waitFor(() => evs.find((e) => e.type === "turn_end"), 10_000);
    expect(turnEnd).toBeTruthy();
    second.conn!.close();
  }, 25_000);

  it("SC-4: scope gate — own-scoped key rejects upgrade to another key's session (403)", async () => {
    await createSession("sess-owned-by-default", API_KEY);
    const result = await wsHandshake({
      host,
      port,
      path: `/v1/session/sess-owned-by-default/ws`,
      apiKey: "sB-own-key",
    });
    expect(result.status).toBe(403);
    expect(result.conn).toBeNull();
  }, 5000);

  it("SC-5: server.stop() sends close frame to attached connections", async () => {
    await createSession("sess-shutdown");
    const result = await wsHandshake({
      host,
      port,
      path: `/v1/session/sess-shutdown/ws`,
      apiKey: API_KEY,
    });
    expect(result.status).toBe(101);
    const conn = result.conn!;
    let closeCode: number | null | undefined;
    conn.onClose((code) => { closeCode = code; });
    await handle.stop();
    // After stop returns, the server-initiated close frame must have been
    // delivered to the client.
    await waitFor(() => (closeCode !== undefined ? true : undefined), 4000);
    expect(closeCode).toBe(1001);
    // Re-create handle so afterEach.stop() is a no-op.
    handle = createHttpServer({
      pool,
      apiKeys: [API_KEY],
      runtimeFactory: async ({ onEvent }) => {
        const r = await buildRuntime({ cwd: t.cwd, configRoot: t.configRoot, onEvent });
        return r as AgentRuntime & HttpServerPromptingRuntime;
      },
    });
  }, 15_000);

  it("SC-6: rate-limit gate blocks upgrade once bucket is empty (429)", async () => {
    await createSession("sess-rated", "sB-rate-key");
    // The createSession() call above consumed the only token for sB-rate-key.
    const result = await wsHandshake({
      host,
      port,
      path: `/v1/session/sess-rated/ws`,
      apiKey: "sB-rate-key",
    });
    expect(result.status).toBe(429);
    expect(result.conn).toBeNull();
  }, 5000);

  it("SC-7: reconnect replays the buffered tail before live events", async () => {
    const sid = "sess-replay";
    await createSession(sid);
    // First WS attach drains the initial turn so we know the buffer
    // contains those events.
    const first = await wsHandshake({
      host,
      port,
      path: `/v1/session/${sid}/ws`,
      apiKey: API_KEY,
    });
    const firstEvents: PooledEvent[] = [];
    first.conn!.onMessage((t) => firstEvents.push(JSON.parse(t) as PooledEvent));
    await waitFor(() => firstEvents.find((e) => e.type === "turn_end"), 8000);
    first.conn!.close();
    first.socket.destroy();

    // Reconnect — the buffered tail (turn_start, turn_end, ...) must be
    // replayed before the channel goes idle.
    const replay = await wsHandshake({
      host,
      port,
      path: `/v1/session/${sid}/ws`,
      apiKey: API_KEY,
    });
    const replayed: PooledEvent[] = [];
    replay.conn!.onMessage((t) => replayed.push(JSON.parse(t) as PooledEvent));
    await waitFor(
      () => (replayed.some((e) => e.type === "turn_end") ? true : undefined),
      4000,
    );
    expect(replayed.some((e) => e.type === "turn_start")).toBe(true);
    expect(replayed.some((e) => e.type === "turn_end")).toBe(true);
    replay.conn!.close();
  }, 20_000);

  it("SC-8: upgrade against a non-existent session yields 404", async () => {
    const result = await wsHandshake({
      host,
      port,
      path: `/v1/session/does-not-exist/ws`,
      apiKey: API_KEY,
    });
    expect(result.status).toBe(404);
    expect(result.conn).toBeNull();
  }, 5000);
});
