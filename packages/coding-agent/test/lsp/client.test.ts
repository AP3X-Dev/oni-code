import { describe, expect, it } from "vitest";
import { LspClient, type LspTransport } from "../../src/lsp/client.js";
import { LspFramingParser, encodeFrame } from "../../src/lsp/framing.js";
import type { LspServerConfig } from "../../src/types.js";

/**
 * In-process mock transport: the "peer" (test side) exchanges JSON-RPC frames
 * with the client without any child process. Useful for unit tests where we
 * want exact control over protocol timing.
 */
function makeMockTransport(): {
  transport: LspTransport;
  /** Peer: read requests the client sent. */
  expectRequest(): Promise<{ id: number; method: string; params: unknown }>;
  /** Peer: send a response back for a given id. */
  sendResponse(id: number, result: unknown): void;
  sendError(id: number, code: number, message: string): void;
  exit(code: number | null, stderr?: string): void;
} {
  const dataCbs: Array<(b: Buffer) => void> = [];
  const exitCbs: Array<(code: number | null, signal: string | null, stderr: string) => void> = [];
  const peerParser = new LspFramingParser();
  const waitingRequest: Array<(m: { id: number; method: string; params: unknown }) => void> = [];
  const queuedRequests: Array<{ id: number; method: string; params: unknown }> = [];
  let closed = false;

  const transport: LspTransport = {
    pid: 9999,
    send(bytes) {
      peerParser.push(bytes);
      for (const msg of peerParser.drain()) {
        const parsed = JSON.parse(msg.body) as {
          id?: number;
          method?: string;
          params?: unknown;
        };
        if (parsed.id !== undefined && parsed.method) {
          const entry = { id: parsed.id, method: parsed.method, params: parsed.params };
          const waiter = waitingRequest.shift();
          if (waiter) waiter(entry);
          else queuedRequests.push(entry);
        }
      }
    },
    onData(cb) {
      dataCbs.push(cb);
    },
    onExit(cb) {
      exitCbs.push(cb);
    },
    close() {
      if (!closed) {
        closed = true;
        for (const cb of exitCbs) cb(0, null, "");
      }
    },
  };

  return {
    transport,
    expectRequest() {
      return new Promise((resolve) => {
        const q = queuedRequests.shift();
        if (q) resolve(q);
        else waitingRequest.push(resolve);
      });
    },
    sendResponse(id, result) {
      const body = JSON.stringify({ jsonrpc: "2.0", id, result });
      for (const cb of dataCbs) cb(encodeFrame(body));
    },
    sendError(id, code, message) {
      const body = JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } });
      for (const cb of dataCbs) cb(encodeFrame(body));
    },
    exit(code, stderr = "") {
      closed = true;
      for (const cb of exitCbs) cb(code, null, stderr);
    },
  };
}

const CONFIG: LspServerConfig = {
  name: "mock",
  command: "mock",
  extensions: [".mock"],
};

const SETTINGS = {
  default_timeout_ms: 2_000,
  default_spawn_timeout_ms: 2_000,
  max_stderr_bytes: 1024,
  shutdown_grace_ms: 200,
} as const;

describe("S15 — LspClient handshake + request", () => {
  it("completes initialize → initialized handshake", async () => {
    const peer = makeMockTransport();
    const client = new LspClient({
      config: CONFIG,
      workspaceRoot: process.cwd(),
      settings: SETTINGS,
      transportFactory: async () => peer.transport,
    });
    const startP = client.start();
    const init = await peer.expectRequest();
    expect(init.method).toBe("initialize");
    peer.sendResponse(init.id, { capabilities: {} });
    await startP;
    // `initialized` is a notification — no id — so expectRequest() would hang.
    // Just verify the client reached the ready state.
    expect(client.state).toBe("ready");
  });

  it("rejects outstanding request with ELSP_TIMEOUT after default_timeout_ms", async () => {
    const peer = makeMockTransport();
    const client = new LspClient({
      config: CONFIG,
      workspaceRoot: process.cwd(),
      settings: { ...SETTINGS, default_timeout_ms: 100 },
      transportFactory: async () => peer.transport,
    });
    const startP = client.start();
    const init = await peer.expectRequest();
    peer.sendResponse(init.id, { capabilities: {} });
    await startP;

    const p = client.request<unknown>("textDocument/hover", { uri: "x" });
    await expect(p).rejects.toMatchObject({ code: "ELSP_TIMEOUT" });
  });

  it("rejects pending requests with ELSP_CRASHED on peer exit", async () => {
    const peer = makeMockTransport();
    const client = new LspClient({
      config: CONFIG,
      workspaceRoot: process.cwd(),
      settings: SETTINGS,
      transportFactory: async () => peer.transport,
    });
    const startP = client.start();
    const init = await peer.expectRequest();
    peer.sendResponse(init.id, { capabilities: {} });
    await startP;

    const p = client.request<unknown>("textDocument/hover", {});
    peer.exit(1, "boom");
    await expect(p).rejects.toMatchObject({ code: "ELSP_CRASHED" });
    expect(client.state).toBe("crashed");
    expect(client.lastStderr).toBe("boom");
  });

  it("surfaces server error as ELSP_SERVER_ERROR", async () => {
    const peer = makeMockTransport();
    const client = new LspClient({
      config: CONFIG,
      workspaceRoot: process.cwd(),
      settings: SETTINGS,
      transportFactory: async () => peer.transport,
    });
    const startP = client.start();
    const init = await peer.expectRequest();
    peer.sendResponse(init.id, { capabilities: {} });
    await startP;

    const p = client.request<unknown>("textDocument/hover", {});
    const req = await peer.expectRequest();
    peer.sendError(req.id, -32601, "method not found");
    await expect(p).rejects.toMatchObject({
      code: "ELSP_SERVER_ERROR",
      message: expect.stringContaining("method not found"),
    });
  });

  it("stop() sends shutdown + exit + transitions to stopped", async () => {
    const peer = makeMockTransport();
    const client = new LspClient({
      config: CONFIG,
      workspaceRoot: process.cwd(),
      settings: SETTINGS,
      transportFactory: async () => peer.transport,
    });
    const startP = client.start();
    const init = await peer.expectRequest();
    peer.sendResponse(init.id, { capabilities: {} });
    await startP;

    const stopP = client.stop();
    const shutdown = await peer.expectRequest();
    expect(shutdown.method).toBe("shutdown");
    peer.sendResponse(shutdown.id, null);
    await stopP;
    expect(client.state).toBe("stopped");
  });
});
