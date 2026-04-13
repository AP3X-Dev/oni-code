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
