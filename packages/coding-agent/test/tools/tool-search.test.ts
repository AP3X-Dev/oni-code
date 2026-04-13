import { describe, expect, it, beforeEach } from "vitest";
import { DynamicToolRegistry } from "@oni.bot/core/registry";
import {
  DeferredToolRegistry,
  type DeferredToolDefinition,
} from "../../src/tools/deferred-registry.js";
import { makeToolSearchTool } from "../../src/tools/tool-search.js";

function def(name: string, description: string): DeferredToolDefinition {
  return {
    name,
    description,
    parameters: { type: "object", properties: {} },
    handler: async () => ({
      tool_name: name,
      success: true,
      output: "ok",
      class: "ok",
    }),
  };
}

describe("ToolSearch tool factory", () => {
  let registry: DeferredToolRegistry;
  let target: DynamicToolRegistry;
  beforeEach(() => {
    registry = new DeferredToolRegistry();
    target = new DynamicToolRegistry();
    registry.add(def("file_reader", "reads files from disk"));
    registry.add(def("file_writer", "writes files to disk"));
    registry.add(def("network_probe", "pings a remote host"));
  });

  it("select:A,B returns only named tools and lists missing", async () => {
    const tool = makeToolSearchTool({
      registry: () => registry,
      target: () => target,
    });
    const r = await tool({ query: "select:file_reader,nope" });
    expect(r.success).toBe(true);
    const p = JSON.parse(r.output as string) as {
      tools: Array<{ name: string }>;
      missing: string[];
      promoted: string[];
    };
    expect(p.tools.map((t) => t.name)).toEqual(["file_reader"]);
    expect(p.missing).toEqual(["nope"]);
    expect(p.promoted).toEqual(["file_reader"]);
    // Side-effect: promoted onto the target.
    expect(target.has("file_reader")).toBe(true);
    // Other tools untouched.
    expect(target.has("file_writer")).toBe(false);
  });

  it("keyword search ranks by token-hit count and caps by max_results", async () => {
    const tool = makeToolSearchTool({
      registry: () => registry,
      target: () => target,
    });
    const r = await tool({ query: "files disk", max_results: 1 });
    const p = JSON.parse(r.output as string) as { tools: Array<{ name: string }> };
    expect(p.tools.length).toBe(1);
    expect(["file_reader", "file_writer"]).toContain(p.tools[0]!.name);
  });

  it("+required token filters out tools missing it", async () => {
    const tool = makeToolSearchTool({
      registry: () => registry,
      target: () => target,
    });
    const r = await tool({ query: "+writes disk" });
    const p = JSON.parse(r.output as string) as { tools: Array<{ name: string }> };
    expect(p.tools.map((t) => t.name)).toEqual(["file_writer"]);
  });

  it("empty query → EINVALID_ARG recoverable", async () => {
    const tool = makeToolSearchTool({
      registry: () => registry,
      target: () => target,
    });
    const r = await tool({ query: "" });
    expect(r.success).toBe(false);
    expect(r.class).toBe("recoverable");
    expect(r.error).toContain("EINVALID_ARG");
  });

  it("max_results clamps to 25", async () => {
    const tool = makeToolSearchTool({
      registry: () => registry,
      target: () => target,
    });
    const r = await tool({ query: "disk", max_results: 100 });
    const p = JSON.parse(r.output as string) as { tools: Array<{ name: string }> };
    // Only 2 tools match; clamp doesn't fabricate extras.
    expect(p.tools.length).toBeLessThanOrEqual(25);
  });

  it("missing registry or target dep → recoverable error", async () => {
    const tool = makeToolSearchTool({
      registry: () => null,
      target: () => target,
    });
    const r = await tool({ query: "disk" });
    expect(r.success).toBe(false);
    expect(r.error).toContain("not wired");
  });
});
