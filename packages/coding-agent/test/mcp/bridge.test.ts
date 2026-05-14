import { describe, expect, it, beforeEach, afterEach } from "vitest";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { DeferredToolRegistry } from "../../src/tools/deferred-registry.js";
import { McpBridge } from "../../src/mcp/bridge.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const MOCK_PATH = join(__dirname, "mock-server.mjs");
const NODE = process.execPath;

describe("McpBridge", () => {
  let reg: DeferredToolRegistry;
  let bridge: McpBridge;
  beforeEach(() => {
    reg = new DeferredToolRegistry();
    bridge = new McpBridge(reg);
  });
  afterEach(async () => {
    await bridge.close();
  });

  it("connect() registers deferred tools prefixed with mcp_<id>_<name>", async () => {
    const res = await bridge.connect({
      id: "fixture",
      command: NODE,
      args: [MOCK_PATH],
      env: { MOCK_MODE: "normal" },
    });
    expect(res.tools).toEqual(["mcp_fixture_echo"]);
    expect(reg.has("mcp_fixture_echo")).toBe(true);
    expect(bridge.listServers()).toEqual([{ id: "fixture", tool_count: 1 }]);
    expect(bridge.listTools("fixture").map((t) => t.name)).toEqual(["echo"]);
  }, 15_000);

  it("registered handler routes back to the server over stdio", async () => {
    await bridge.connect({
      id: "fixture",
      command: NODE,
      args: [MOCK_PATH],
      env: { MOCK_MODE: "normal" },
    });
    const def = reg.get("mcp_fixture_echo");
    expect(def).toBeDefined();
    const result = await def!.handler({ text: "hello" }, {});
    expect(result.success).toBe(true);
    expect(result.output).toBe("echoed:hello");
  }, 15_000);

  it("duplicate server id rejects with EMCP_INVALID_ARG", async () => {
    await bridge.connect({
      id: "fixture",
      command: NODE,
      args: [MOCK_PATH],
      env: { MOCK_MODE: "normal" },
    });
    await expect(
      bridge.connect({
        id: "fixture",
        command: NODE,
        args: [MOCK_PATH],
        env: { MOCK_MODE: "normal" },
      }),
    ).rejects.toThrow(/EMCP_INVALID_ARG|already connected/);
  }, 15_000);

  it("invalid server id rejected before spawn", async () => {
    await expect(
      bridge.connect({
        id: "bad id!",
        command: NODE,
        args: [MOCK_PATH],
      }),
    ).rejects.toThrow(/EMCP_INVALID_ARG/);
  });

  it("fail-init: connect() rejects with EMCP_CONNECT_FAILED and does not register tools", async () => {
    await expect(
      bridge.connect({
        id: "bad",
        command: NODE,
        args: [MOCK_PATH],
        env: { MOCK_MODE: "fail-init" },
        requestTimeoutMs: 1000,
      }),
    ).rejects.toThrow(/EMCP_CONNECT_FAILED/);
    expect(reg.list()).toEqual([]);
    expect(bridge.listServers()).toEqual([]);
  }, 15_000);

  it("disconnect(): subsequent calls against promoted tools return EMCP_DISCONNECTED", async () => {
    await bridge.connect({
      id: "fixture",
      command: NODE,
      args: [MOCK_PATH],
      env: { MOCK_MODE: "normal" },
    });
    const def = reg.get("mcp_fixture_echo");
    const handler = def!.handler;
    await bridge.disconnect("fixture");
    const result = await handler({ text: "x" }, {});
    expect(result.success).toBe(false);
    expect(result.error).toContain("EMCP_DISCONNECTED");
  }, 15_000);

  it("listResources / readResource surface the server's resources", async () => {
    await bridge.connect({
      id: "fixture",
      command: NODE,
      args: [MOCK_PATH],
      env: { MOCK_MODE: "normal" },
    });
    const resources = await bridge.listResources("fixture");
    expect(resources.map((r) => r.uri)).toEqual([
      "mock://doc/intro",
      "mock://doc/readme",
    ]);
    const read = await bridge.readResource("fixture", "mock://doc/intro");
    expect(read.contents[0]!.text).toBe("body-of:mock://doc/intro");
  }, 15_000);

  it("listPrompts / getPrompt surface the server's prompts", async () => {
    await bridge.connect({
      id: "fixture",
      command: NODE,
      args: [MOCK_PATH],
      env: { MOCK_MODE: "normal" },
    });
    const prompts = await bridge.listPrompts("fixture");
    expect(prompts.map((p) => p.name)).toEqual(["greet"]);
    const got = await bridge.getPrompt("fixture", "greet", { who: "parity" });
    expect(got.messages[0]!.content.text).toBe("hello parity");
  }, 15_000);

  it("readResource after disconnect rejects with EMCP_DISCONNECTED", async () => {
    await bridge.connect({
      id: "fixture",
      command: NODE,
      args: [MOCK_PATH],
      env: { MOCK_MODE: "normal" },
    });
    await bridge.disconnect("fixture");
    await expect(
      bridge.readResource("fixture", "mock://doc/intro"),
    ).rejects.toThrow(/EMCP_DISCONNECTED/);
  }, 15_000);

  it("reconnect: after an unclean close, bridge reconnects and re-registers tools", async () => {
    // Connect with reconnect enabled; server exits 30ms after the first
    // tools/call; we verify a second call succeeds because the bridge
    // has re-spawned the subprocess.
    await bridge.connect({
      id: "fixture",
      command: NODE,
      args: [MOCK_PATH],
      env: { MOCK_MODE: "exit-after-call" },
      reconnect: { enabled: true, initialDelayMs: 50, maxDelayMs: 200 },
    });
    const def = reg.get("mcp_fixture_echo");
    expect(def).toBeDefined();

    // First call: triggers server's exit timer after responding.
    const r1 = await def!.handler({ text: "first" }, {});
    expect(r1.success).toBe(true);
    expect(r1.output).toBe("echoed:first");

    // Wait for the subprocess to exit + the bridge to finish reconnecting.
    // Need enough time for: exit timer (30ms) + stdout-close detection +
    // initialDelayMs (50ms) + re-spawn + handshake (~200ms on Windows).
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      const servers = bridge.listServers();
      const entry = servers.find((s) => s.id === "fixture");
      if (entry) {
        // Query connected status via a probe call on the new client.
        try {
          const r2 = await def!.handler({ text: "after-reconnect" }, {});
          if (r2.success && r2.output === "echoed:after-reconnect") return;
        } catch {
          /* still reconnecting */
        }
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error("bridge did not reconnect within deadline");
  }, 20_000);

  it("reconnect disabled (default): unclean close leaves the entry disconnected", async () => {
    await bridge.connect({
      id: "fixture",
      command: NODE,
      args: [MOCK_PATH],
      env: { MOCK_MODE: "exit-after-call" },
      // No reconnect policy → default is disabled.
    });
    const def = reg.get("mcp_fixture_echo");
    expect(def).toBeDefined();
    const r1 = await def!.handler({ text: "first" }, {});
    expect(r1.success).toBe(true);
    // Give the server time to exit + the client to notice.
    await new Promise((r) => setTimeout(r, 500));
    const r2 = await def!.handler({ text: "second" }, {});
    expect(r2.success).toBe(false);
    expect(r2.error).toContain("EMCP_DISCONNECTED");
    expect(r2.error).not.toContain("EMCP_TRANSPORT_CLOSED");
  }, 15_000);

  it("disconnect(): drops unpromoted deferred entries owned by the server", async () => {
    await bridge.connect({
      id: "fixture",
      command: NODE,
      args: [MOCK_PATH],
      env: { MOCK_MODE: "normal" },
    });
    expect(reg.has("mcp_fixture_echo")).toBe(true);
    // Intentionally NOT promoting — ensure the deferred entry is dropped
    // by disconnect (pool-budget reclaim, no zombie entries).
    await bridge.disconnect("fixture");
    expect(reg.has("mcp_fixture_echo")).toBe(false);
  }, 15_000);
});
