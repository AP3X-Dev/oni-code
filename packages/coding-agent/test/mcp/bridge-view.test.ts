import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { DeferredToolRegistry } from "../../src/tools/deferred-registry.js";
import { McpBridge } from "../../src/mcp/bridge.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const MOCK_PATH = join(__dirname, "mock-server.mjs");
const NODE = process.execPath;

/**
 * Slice E — McpBridge.view() multi-runtime pooling.
 *
 * Covers the bridge layer directly: parent owns the subprocess; two
 * views register their own deferred entries pointing back at the
 * parent's client. Ownership + abort scope + permission gating +
 * disconnect-propagation all exercised without spinning up a full
 * runtime tree.
 */
describe("McpBridge.view() — subagent-facing proxy", () => {
  let parentReg: DeferredToolRegistry;
  let parentBridge: McpBridge;

  beforeEach(() => {
    parentReg = new DeferredToolRegistry();
    parentBridge = new McpBridge(parentReg);
  });

  afterEach(async () => {
    await parentBridge.close();
  });

  it("SC-1: parent + two views all route calls to the same underlying subprocess", async () => {
    await parentBridge.connect({
      id: "shared",
      command: NODE,
      args: [MOCK_PATH],
      env: { MOCK_MODE: "normal" },
    });
    const childA = new DeferredToolRegistry();
    const childB = new DeferredToolRegistry();
    const viewA = parentBridge.view({ childDeferred: childA });
    const viewB = parentBridge.view({ childDeferred: childB });

    // Both views see the same tool advertised by the parent.
    expect(childA.has("mcp_shared_echo")).toBe(true);
    expect(childB.has("mcp_shared_echo")).toBe(true);
    expect(parentBridge.listServers()).toEqual([{ id: "shared", tool_count: 1 }]);

    // Parent + both views invoke the same tool; outputs prove they all
    // hit the same subprocess (same echo format, same server instance).
    const parentHandler = parentReg.get("mcp_shared_echo")!.handler;
    const viewAHandler = childA.get("mcp_shared_echo")!.handler;
    const viewBHandler = childB.get("mcp_shared_echo")!.handler;

    const [p, a, b] = await Promise.all([
      parentHandler({ text: "from-parent" }, {}),
      viewAHandler({ text: "from-A" }, {}),
      viewBHandler({ text: "from-B" }, {}),
    ]);
    expect(p.success).toBe(true);
    expect(a.success).toBe(true);
    expect(b.success).toBe(true);
    expect(p.output).toBe("echoed:from-parent");
    expect(a.output).toBe("echoed:from-A");
    expect(b.output).toBe("echoed:from-B");
  }, 15_000);

  it("SC-2: view.disconnect(id) only unbinds the view's child entries; parent subprocess stays up", async () => {
    await parentBridge.connect({
      id: "shared",
      command: NODE,
      args: [MOCK_PATH],
      env: { MOCK_MODE: "normal" },
    });
    const child = new DeferredToolRegistry();
    const view = parentBridge.view({ childDeferred: child });
    expect(child.has("mcp_shared_echo")).toBe(true);

    await view.disconnect("shared");
    expect(child.has("mcp_shared_echo")).toBe(false);
    expect(view.ownedToolCount()).toBe(0);
    // Parent is untouched — its handler still works, subprocess still up.
    expect(parentReg.has("mcp_shared_echo")).toBe(true);
    expect(parentBridge.listServers()).toEqual([{ id: "shared", tool_count: 1 }]);
    const result = await parentReg.get("mcp_shared_echo")!.handler({ text: "still-alive" }, {});
    expect(result.success).toBe(true);
    expect(result.output).toBe("echoed:still-alive");
  }, 15_000);

  it("SC-3: parent.disconnect(id) → view's child handlers surface EMCP_DISCONNECTED", async () => {
    await parentBridge.connect({
      id: "shared",
      command: NODE,
      args: [MOCK_PATH],
      env: { MOCK_MODE: "normal" },
    });
    const child = new DeferredToolRegistry();
    const view = parentBridge.view({ childDeferred: child });
    const handler = child.get("mcp_shared_echo")!.handler;
    // Baseline: works while parent is connected.
    const ok = await handler({ text: "pre" }, {});
    expect(ok.success).toBe(true);

    await parentBridge.disconnect("shared");
    // Parent registry also drops the entry; but the child's own entry is
    // still in the child registry — its handler must now surface the
    // disconnected error at call time.
    const after = await handler({ text: "post" }, {});
    expect(after.success).toBe(false);
    expect(after.error).toContain("EMCP_DISCONNECTED: shared");
    void view;
  }, 15_000);

  it("SC-4: permissionCheck → false blocks the view's call with EMCP_PERMISSION_DENIED; parent unaffected", async () => {
    await parentBridge.connect({
      id: "shared",
      command: NODE,
      args: [MOCK_PATH],
      env: { MOCK_MODE: "normal" },
    });
    const child = new DeferredToolRegistry();
    const calls: Array<{ server_id: string; tool: string }> = [];
    const view = parentBridge.view({
      childDeferred: child,
      permissionCheck: async ({ server_id, tool }) => {
        calls.push({ server_id, tool });
        return tool !== "echo"; // deny echo specifically
      },
    });
    const denied = await child.get("mcp_shared_echo")!.handler({ text: "nope" }, {});
    expect(denied.success).toBe(false);
    expect(denied.error).toContain("EMCP_PERMISSION_DENIED: shared/echo");
    expect(calls).toHaveLength(1);

    // Parent call is unaffected — no permission check on the parent's handler.
    const allowed = await parentReg.get("mcp_shared_echo")!.handler({ text: "ok" }, {});
    expect(allowed.success).toBe(true);
    void view;
  }, 15_000);

  it("view.close() clears all child entries without touching parent", async () => {
    await parentBridge.connect({
      id: "shared",
      command: NODE,
      args: [MOCK_PATH],
      env: { MOCK_MODE: "normal" },
    });
    const child = new DeferredToolRegistry();
    const view = parentBridge.view({ childDeferred: child });
    expect(view.ownedToolCount()).toBe(1);
    await view.close();
    expect(view.ownedToolCount()).toBe(0);
    expect(child.has("mcp_shared_echo")).toBe(false);
    expect(parentReg.has("mcp_shared_echo")).toBe(true);
  }, 15_000);

  it("read passthroughs (listServers / listTools / listResources / listPrompts) forward to parent", async () => {
    await parentBridge.connect({
      id: "shared",
      command: NODE,
      args: [MOCK_PATH],
      env: { MOCK_MODE: "normal" },
    });
    const child = new DeferredToolRegistry();
    const view = parentBridge.view({ childDeferred: child });

    expect(view.listServers()).toEqual([{ id: "shared", tool_count: 1 }]);
    expect(view.listTools("shared").map((t) => t.name)).toEqual(["echo"]);

    const resources = await view.listResources("shared");
    expect(resources.map((r) => r.uri)).toContain("mock://doc/intro");

    const prompts = await view.listPrompts("shared");
    expect(prompts.map((p) => p.name)).toEqual(["greet"]);

    const read = await view.readResource("shared", "mock://doc/intro");
    expect(read.contents[0]!.text).toContain("mock://doc/intro");

    const got = await view.getPrompt("shared", "greet", { who: "world" });
    expect(got.messages[0]!.content.text).toContain("hello world");
  }, 15_000);

  it("syncTools() is idempotent — re-running after a tool is already registered doesn't duplicate", async () => {
    await parentBridge.connect({
      id: "shared",
      command: NODE,
      args: [MOCK_PATH],
      env: { MOCK_MODE: "normal" },
    });
    const child = new DeferredToolRegistry();
    const view = parentBridge.view({ childDeferred: child });
    const before = view.ownedToolCount();
    view.syncTools();
    view.syncTools();
    expect(view.ownedToolCount()).toBe(before);
  }, 15_000);
});
