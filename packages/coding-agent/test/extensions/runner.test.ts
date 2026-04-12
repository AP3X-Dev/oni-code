import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DynamicToolRegistry } from "@oni.bot/core/registry";
import { ExtensionHost } from "../../src/extensions/runner.js";
import { ToolHost } from "../../src/tool-host.js";
import { SlashRegistry } from "../../src/slash-commands/registry.js";
import type { ExtensionAPI, ExtensionContext } from "../../src/types.js";

function makeCtx(): ExtensionContext {
  return { session_id: "s-1", cwd: "/tmp" };
}

function makeHost(): { host: ExtensionHost; toolHost: ToolHost; slashes: SlashRegistry } {
  const toolHost = new ToolHost(new DynamicToolRegistry());
  const slashes = new SlashRegistry();
  const host = new ExtensionHost({ toolHost, slashRegistry: slashes });
  return { host, toolHost, slashes };
}

describe("ExtensionHost — load / list", () => {
  let h: ReturnType<typeof makeHost>;
  beforeEach(() => { h = makeHost(); });

  it("loads an extension and surfaces its tool/command registrations", async () => {
    await h.host.load("ext-a", "/path/a.ts", (api: ExtensionAPI) => {
      api.register_tool({
        name: "custom_tool",
        description: "test tool",
        parameters: { type: "object", properties: {} },
        execute: async () => ({ tool_name: "custom_tool", success: true, output: "ran" }),
      });
      api.register_command({
        name: "mycmd",
        description: "my cmd",
        handler: () => {},
      });
    });
    expect(h.host.list()).toEqual(["ext-a"]);
    expect(h.toolHost.has("custom_tool")).toBe(true);
    expect(h.slashes.has("mycmd")).toBe(true);
  });

  it("first-wins on name collision (emits extension_error)", async () => {
    const errors: unknown[] = [];
    h.host.on("extension_error", (e) => errors.push(e));
    await h.host.load("ext-a", "/a.ts", () => {});
    await h.host.load("ext-a", "/b.ts", () => {});
    expect(h.host.list()).toEqual(["ext-a"]);
    expect(errors.length).toBe(1);
    expect(String((errors[0] as { error: string }).error)).toMatch(/already loaded/);
  });

  it("unload removes the extension's tools and commands", async () => {
    await h.host.load("ext", "/a.ts", (api: ExtensionAPI) => {
      api.register_tool({
        name: "t1",
        description: "",
        parameters: { type: "object", properties: {} },
        execute: async () => ({ tool_name: "t1", success: true, output: "" }),
      });
      api.register_command({ name: "c1", description: "", handler: () => {} });
    });
    expect(h.toolHost.has("t1")).toBe(true);
    expect(h.slashes.has("c1")).toBe(true);
    await h.host.unload("ext");
    expect(h.toolHost.has("t1")).toBe(false);
    expect(h.slashes.has("c1")).toBe(false);
  });

  it("reload applies new registrations over old", async () => {
    await h.host.load("ext", "/a.ts", (api: ExtensionAPI) => {
      api.register_tool({
        name: "old",
        description: "",
        parameters: { type: "object", properties: {} },
        execute: async () => ({ tool_name: "old", success: true, output: "" }),
      });
    });
    await h.host.reload("ext", "/a.ts", (api: ExtensionAPI) => {
      api.register_tool({
        name: "new",
        description: "",
        parameters: { type: "object", properties: {} },
        execute: async () => ({ tool_name: "new", success: true, output: "" }),
      });
    });
    expect(h.toolHost.has("old")).toBe(false);
    expect(h.toolHost.has("new")).toBe(true);
  });

  it("setup throw rolls back partial registrations + emits extension_error", async () => {
    const errors: unknown[] = [];
    h.host.on("extension_error", (e) => errors.push(e));
    await h.host.load("bad", "/b.ts", (api: ExtensionAPI) => {
      api.register_tool({
        name: "partial",
        description: "",
        parameters: { type: "object", properties: {} },
        execute: async () => ({ tool_name: "partial", success: true, output: "" }),
      });
      throw new Error("setup failed");
    });
    expect(h.host.list()).toEqual([]);
    // Rolled back.
    expect(h.toolHost.has("partial")).toBe(false);
    expect(errors.length).toBe(1);
  });
});

describe("ExtensionHost — dispatch (hook order + isolation)", () => {
  let h: ReturnType<typeof makeHost>;
  beforeEach(() => { h = makeHost(); });

  it("invokes handlers for the matching event across extensions", async () => {
    const calls: string[] = [];
    await h.host.load("a", "/a.ts", (api) => {
      api.on("session_start", () => void calls.push("a"));
    });
    await h.host.load("b", "/b.ts", (api) => {
      api.on("session_start", () => void calls.push("b"));
    });
    await h.host.dispatch("session_start", {}, makeCtx());
    expect(calls).toEqual(["a", "b"]);
  });

  it("a handler throw surfaces extension_error but siblings still run", async () => {
    const errors: unknown[] = [];
    h.host.on("extension_error", (e) => errors.push(e));
    const calls: string[] = [];
    await h.host.load("a", "/a.ts", (api) => {
      api.on("turn_start", () => {
        throw new Error("boom");
      });
    });
    await h.host.load("b", "/b.ts", (api) => {
      api.on("turn_start", () => void calls.push("b"));
    });
    await h.host.dispatch("turn_start", {}, makeCtx());
    expect(calls).toEqual(["b"]);
    expect(errors.length).toBe(1);
    expect((errors[0] as { error: string }).error).toMatch(/boom/);
  });
});

describe("ExtensionHost — tool_call / tool_result aggregation", () => {
  let h: ReturnType<typeof makeHost>;
  beforeEach(() => { h = makeHost(); });

  it("first block decision wins; other handlers still run", async () => {
    const seen: string[] = [];
    await h.host.load("a", "/a.ts", (api) => {
      api.on("tool_call", () => {
        seen.push("a");
        return { block: true, reason: "policy" };
      });
    });
    await h.host.load("b", "/b.ts", (api) => {
      api.on("tool_call", () => {
        seen.push("b");
        return { block: true, reason: "second" };
      });
    });
    const result = await h.host.dispatchToolCall({ name: "bash", args: {} }, makeCtx());
    expect(result).toEqual({ block: true, reason: "policy" });
    expect(seen).toEqual(["a", "b"]);
  });

  it("tool_result override: first non-void wins", async () => {
    await h.host.load("a", "/a.ts", (api) => {
      api.on("tool_result", () => ({ content: "overridden" }));
    });
    await h.host.load("b", "/b.ts", (api) => {
      api.on("tool_result", () => ({ content: "should-not-win" }));
    });
    const r = await h.host.dispatchToolResult(
      { name: "read_file", result: { tool_name: "read_file", success: true, output: "raw" } },
      makeCtx(),
    );
    expect(r).toEqual({ content: "overridden" });
  });
});
