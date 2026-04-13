import { describe, expect, it } from "vitest";
import { LspManager, type LspManagerEvent } from "../../src/lsp/manager.js";
import type { LspTransport } from "../../src/lsp/client.js";
import { LspFramingParser, encodeFrame } from "../../src/lsp/framing.js";
import type { LspSettings } from "../../src/types.js";

/**
 * Auto-responding mock transport: as soon as the client sends `initialize`,
 * reply `{capabilities:{}}`. As soon as `shutdown`, reply null. All other
 * requests hang (this harness is for lifecycle tests).
 */
function makeAutoTransport(): { transport: LspTransport; exit(code: number): void } {
  const dataCbs: Array<(b: Buffer) => void> = [];
  const exitCbs: Array<(code: number | null, signal: string | null, stderr: string) => void> = [];
  const parser = new LspFramingParser();
  let closed = false;
  const transport: LspTransport = {
    pid: 7777,
    send(bytes) {
      parser.push(bytes);
      for (const msg of parser.drain()) {
        const parsed = JSON.parse(msg.body) as {
          id?: number;
          method?: string;
        };
        if (parsed.id !== undefined && (parsed.method === "initialize" || parsed.method === "shutdown")) {
          const body = JSON.stringify({
            jsonrpc: "2.0",
            id: parsed.id,
            result: parsed.method === "initialize" ? { capabilities: {} } : null,
          });
          setImmediate(() => {
            for (const cb of dataCbs) cb(encodeFrame(body));
          });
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
    exit(code) {
      if (!closed) {
        closed = true;
        for (const cb of exitCbs) cb(code, null, "");
      }
    },
  };
}

const baseSettings: LspSettings = {
  servers: {
    typescript: {
      name: "typescript",
      command: "mock",
      extensions: [".ts", ".tsx"],
    },
    python: {
      name: "python",
      command: "mock",
      extensions: [".py"],
    },
    rust: {
      name: "rust",
      command: "mock",
      extensions: [".rs"],
    },
  },
  default_timeout_ms: 1000,
  default_spawn_timeout_ms: 1000,
  max_stderr_bytes: 1024,
  shutdown_grace_ms: 100,
  max_concurrent_servers: 2,
  workspace_symbols_limit: 50,
};

describe("S15 — LspManager", () => {
  it("resolveFor picks config by extension", () => {
    const mgr = new LspManager({ workspaceRoot: process.cwd(), settings: baseSettings });
    expect(mgr.resolveFor("a/b/c.ts")?.name).toBe("typescript");
    expect(mgr.resolveFor("a/b/c.TSX")?.name).toBe("typescript");
    expect(mgr.resolveFor("a.py")?.name).toBe("python");
    expect(mgr.resolveFor("a.unknown")).toBeNull();
    expect(mgr.resolveFor("no-ext")).toBeNull();
  });

  it("startFor lazy-spawns once per language and reuses on second call", async () => {
    const events: LspManagerEvent[] = [];
    const mgr = new LspManager({
      workspaceRoot: process.cwd(),
      settings: baseSettings,
      transportFactory: async () => makeAutoTransport().transport,
      onEvent: (e) => events.push(e),
    });
    const a = await mgr.startFor("src/a.ts");
    const b = await mgr.startFor("src/b.tsx");
    expect(a).toBe(b);
    expect(events.filter((e) => e.type === "lsp_server_started")).toHaveLength(1);
    await mgr.shutdownAll();
  });

  it("LRU-evicts oldest when max_concurrent_servers exceeded", async () => {
    const events: LspManagerEvent[] = [];
    const mgr = new LspManager({
      workspaceRoot: process.cwd(),
      settings: { ...baseSettings, max_concurrent_servers: 2 },
      transportFactory: async () => makeAutoTransport().transport,
      onEvent: (e) => events.push(e),
    });
    await mgr.startFor("a.ts"); // typescript
    await mgr.startFor("b.py"); // python
    await mgr.startFor("c.rs"); // rust — should evict typescript
    const live = mgr.list().map((x) => x.name).sort();
    expect(live).toEqual(["python", "rust"]);
    const evictions = events.filter(
      (e) => e.type === "lsp_server_stopped" && e.reason === "evicted",
    );
    expect(evictions).toHaveLength(1);
    expect(evictions[0]!.type === "lsp_server_stopped" && evictions[0].name).toBe("typescript");
    await mgr.shutdownAll();
  });

  it("shutdown(name) stops a single client and emits a `requested` event", async () => {
    const events: LspManagerEvent[] = [];
    const mgr = new LspManager({
      workspaceRoot: process.cwd(),
      settings: baseSettings,
      transportFactory: async () => makeAutoTransport().transport,
      onEvent: (e) => events.push(e),
    });
    await mgr.startFor("a.ts");
    expect(mgr.list()).toHaveLength(1);
    const ok = await mgr.shutdown("typescript");
    expect(ok).toBe(true);
    expect(mgr.list()).toHaveLength(0);
    const stopped = events.filter(
      (e) => e.type === "lsp_server_stopped" && e.reason === "requested",
    );
    expect(stopped).toHaveLength(1);
  });
});
