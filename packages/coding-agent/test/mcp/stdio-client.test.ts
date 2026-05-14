import { describe, expect, it, afterEach } from "vitest";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { McpStdioClient } from "../../src/mcp/stdio-client.js";

/**
 * S19 — McpStdioClient unit tests. Uses a subprocess mock MCP server
 * (`mock-server.mjs`) whose behavior is selected via MOCK_MODE env.
 */

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const MOCK_PATH = join(__dirname, "mock-server.mjs");
const NODE = process.execPath;

let clientUnderTest: McpStdioClient | null = null;

afterEach(async () => {
  if (clientUnderTest) {
    await clientUnderTest.close();
    clientUnderTest = null;
  }
});

describe("McpStdioClient — handshake + tools", () => {
  it("initialize() returns serverInfo and flips the initialized flag", async () => {
    const c = new McpStdioClient({ command: NODE, args: [MOCK_PATH], env: { MOCK_MODE: "normal" } });
    clientUnderTest = c;
    const res = await c.initialize();
    expect(res.protocolVersion).toBeDefined();
    expect(res.serverInfo.name).toBe("mock");
    expect(c.initialized).toBe(true);
  }, 10_000);

  it("listTools() returns parsed tool definitions", async () => {
    const c = new McpStdioClient({ command: NODE, args: [MOCK_PATH], env: { MOCK_MODE: "normal" } });
    clientUnderTest = c;
    await c.initialize();
    const tools = await c.listTools();
    expect(tools.length).toBe(1);
    expect(tools[0]!.name).toBe("echo");
    expect(tools[0]!.description).toContain("text argument");
    expect(tools[0]!.inputSchema).toBeDefined();
  }, 10_000);

  it("listTools() returns [] when server has none", async () => {
    const c = new McpStdioClient({ command: NODE, args: [MOCK_PATH], env: { MOCK_MODE: "no-tools" } });
    clientUnderTest = c;
    await c.initialize();
    expect(await c.listTools()).toEqual([]);
  }, 10_000);

  it("callTool() round-trips args and returns content", async () => {
    const c = new McpStdioClient({ command: NODE, args: [MOCK_PATH], env: { MOCK_MODE: "normal" } });
    clientUnderTest = c;
    await c.initialize();
    const r = await c.callTool("echo", { text: "hi" });
    expect(r.isError).toBe(false);
    expect(r.content[0]?.text).toBe("echoed:hi");
  }, 10_000);

  it("late writes after an unclean child exit reject without leaking EPIPE", async () => {
    const c = new McpStdioClient({
      command: NODE,
      args: [MOCK_PATH],
      env: { MOCK_MODE: "exit-after-call" },
      requestTimeoutMs: 2000,
    });
    clientUnderTest = c;
    await c.initialize();
    const r = await c.callTool("echo", { text: "first" });
    expect(r.isError).toBe(false);

    await new Promise((resolve) => setTimeout(resolve, 100));
    await expect(c.callTool("echo", { text: "second" })).rejects.toThrow(
      /EMCP_TRANSPORT_CLOSED/,
    );
  }, 10_000);

  it("rejects listTools() before initialize()", async () => {
    const c = new McpStdioClient({ command: NODE, args: [MOCK_PATH], env: { MOCK_MODE: "normal" } });
    clientUnderTest = c;
    await expect(c.listTools()).rejects.toThrow(/EMCP_INVALID_ARG|not initialized/);
  });

  it("request timeout → EMCP_TIMEOUT", async () => {
    // Request timeout wide enough for spawn + initialize handshake on
    // contended Windows CI, but well inside the mock's 15s slow-call delay
    // so the tools/call request trips its timer.
    const c = new McpStdioClient({
      command: NODE,
      args: [MOCK_PATH],
      env: { MOCK_MODE: "slow-call" },
      requestTimeoutMs: 2000,
    });
    clientUnderTest = c;
    await c.initialize();
    await expect(c.callTool("echo", { text: "x" })).rejects.toThrow(/EMCP_TIMEOUT/);
  }, 15_000);

  it("fail-init: initialize() rejects with EMCP_RPC_ERROR", async () => {
    // Opt-8 Item #8 — backlog: under full-suite load this flaked
    // because the 1000ms requestTimeoutMs was tighter than Windows'
    // node-spawn cold-start time (~1-3s under vitest-forks
    // concurrency). The server always sends the error frame; the
    // race was on whether the client's timer tripped first. 8000ms
    // is well inside the 10_000ms test deadline AND well above any
    // observed spawn + stdin-framing latency.
    const c = new McpStdioClient({
      command: NODE,
      args: [MOCK_PATH],
      env: { MOCK_MODE: "fail-init" },
      requestTimeoutMs: 8000,
    });
    clientUnderTest = c;
    await expect(c.initialize()).rejects.toThrow(/EMCP_RPC_ERROR|init refused/);
  }, 10_000);

  it("listResources() returns parsed descriptors", async () => {
    const c = new McpStdioClient({ command: NODE, args: [MOCK_PATH], env: { MOCK_MODE: "normal" } });
    clientUnderTest = c;
    await c.initialize();
    const res = await c.listResources();
    expect(res.map((r) => r.uri)).toEqual(["mock://doc/intro", "mock://doc/readme"]);
    expect(res[0]!.mimeType).toBe("text/plain");
  }, 10_000);

  it("readResource() echoes the requested uri as text content", async () => {
    const c = new McpStdioClient({ command: NODE, args: [MOCK_PATH], env: { MOCK_MODE: "normal" } });
    clientUnderTest = c;
    await c.initialize();
    const r = await c.readResource("mock://doc/intro");
    expect(r.contents[0]!.uri).toBe("mock://doc/intro");
    expect(r.contents[0]!.text).toBe("body-of:mock://doc/intro");
  }, 10_000);

  it("listPrompts() returns prompt descriptors", async () => {
    const c = new McpStdioClient({ command: NODE, args: [MOCK_PATH], env: { MOCK_MODE: "normal" } });
    clientUnderTest = c;
    await c.initialize();
    const ps = await c.listPrompts();
    expect(ps.map((p) => p.name)).toEqual(["greet"]);
    expect(ps[0]!.arguments?.[0]?.name).toBe("who");
  }, 10_000);

  it("getPrompt() interpolates args into messages", async () => {
    const c = new McpStdioClient({ command: NODE, args: [MOCK_PATH], env: { MOCK_MODE: "normal" } });
    clientUnderTest = c;
    await c.initialize();
    const r = await c.getPrompt("greet", { who: "oni" });
    expect(r.messages[0]!.role).toBe("user");
    expect(r.messages[0]!.content.text).toBe("hello oni");
  }, 10_000);

  it("close() is idempotent and cancels pending requests", async () => {
    const c = new McpStdioClient({
      command: NODE,
      args: [MOCK_PATH],
      env: { MOCK_MODE: "slow-call" },
      requestTimeoutMs: 20_000,
    });
    clientUnderTest = c;
    await c.initialize();
    const pending = c.callTool("echo", { text: "x" });
    await new Promise((r) => setTimeout(r, 20));
    await c.close();
    await expect(pending).rejects.toThrow(/EMCP_TRANSPORT_CLOSED/);
    // Second close is a no-op.
    await c.close();
  }, 10_000);
});
