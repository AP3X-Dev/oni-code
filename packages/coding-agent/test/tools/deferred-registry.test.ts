import { describe, expect, it, beforeEach } from "vitest";
import { DynamicToolRegistry } from "@oni.bot/core/registry";
import {
  DeferredToolRegistry,
  rankTools,
  type DeferredToolDefinition,
} from "../../src/tools/deferred-registry.js";

/**
 * S18 — unit tests for the deferred-tool registry + pure ranker.
 */

function def(
  name: string,
  description = "",
  params: Record<string, unknown> = { type: "object", properties: {} },
): DeferredToolDefinition {
  return {
    name,
    description,
    parameters: params,
    handler: async () => ({
      tool_name: name,
      success: true,
      output: "",
      class: "ok",
    }),
  };
}

describe("rankTools (pure)", () => {
  it("scores by token-hit count, descending", () => {
    const pool: DeferredToolDefinition[] = [
      def("file_reader", "reads files from disk"),
      def("network", "makes HTTP requests"),
      def("file_writer", "writes files to disk"),
    ];
    const out = rankTools("files read", pool);
    expect(out.map((t) => t.name)).toEqual(["file_reader", "file_writer"]);
    // file_reader matches both "files" and "read" → score 2
    // file_writer matches "files" only → score 1
    // network matches neither → zero-score drop
    expect(out[0]!.score).toBeGreaterThan(out[1]!.score);
  });

  it("filters by required tokens (+prefix)", () => {
    const pool: DeferredToolDefinition[] = [
      def("file_reader", "reads files from disk"),
      def("file_writer", "writes files to disk"),
    ];
    const out = rankTools("+read files", pool);
    expect(out.map((t) => t.name)).toEqual(["file_reader"]);
  });

  it("drops zero-score tools", () => {
    const pool: DeferredToolDefinition[] = [
      def("alpha", "lorem"),
      def("beta", "ipsum"),
    ];
    const out = rankTools("no-match-anywhere", pool);
    expect(out).toEqual([]);
  });

  it("ties are broken by tool name alphabetically", () => {
    const pool: DeferredToolDefinition[] = [
      def("zz_tool", "reads"),
      def("aa_tool", "reads"),
    ];
    const out = rankTools("reads", pool);
    expect(out.map((t) => t.name)).toEqual(["aa_tool", "zz_tool"]);
  });
});

describe("DeferredToolRegistry", () => {
  let reg: DeferredToolRegistry;
  beforeEach(() => {
    reg = new DeferredToolRegistry();
  });

  it("add → has → get roundtrip", () => {
    const d = def("x", "tester");
    reg.add(d);
    expect(reg.has("x")).toBe(true);
    expect(reg.get("x")?.description).toBe("tester");
    expect(reg.list()).toEqual(["x"]);
  });

  it("search ranks by token hits", () => {
    reg.add(def("network_probe", "pings a host over ICMP"));
    reg.add(def("disk_scan", "enumerates files on disk"));
    const hits = reg.search("files disk");
    expect(hits.map((h) => h.name)).toEqual(["disk_scan"]);
  });

  it("promote registers on target and removes from pool (idempotent)", () => {
    const target = new DynamicToolRegistry();
    reg.add(def("foo", "bar"));
    expect(target.has("foo")).toBe(false);
    reg.promote("foo", target);
    expect(target.has("foo")).toBe(true);
    expect(reg.has("foo")).toBe(false);
    // Idempotent: re-promote with a fresh add + same target is a no-op on target count.
    reg.add(def("foo", "bar"));
    reg.promote("foo", target);
    expect(target.has("foo")).toBe(true);
    expect(target.list()).toEqual(["foo"]);
  });

  it("promote returns false for unknown name", () => {
    const target = new DynamicToolRegistry();
    const r = reg.promote("nope", target);
    expect(r).toBe(false);
  });

  it("delete removes without promoting; returns false for unknown", () => {
    reg.add(def("x", "y"));
    expect(reg.delete("x")).toBe(true);
    expect(reg.has("x")).toBe(false);
    expect(reg.delete("x")).toBe(false);
  });
});
