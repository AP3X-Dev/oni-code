import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DynamicToolRegistry } from "@oni.bot/core/registry";
import { registerBuiltinTools } from "../../src/tools/index.js";

describe("registerBuiltinTools", () => {
  let root: string;
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "oni-reg-"));
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("registers all seven v1 tools", () => {
    const r = new DynamicToolRegistry();
    registerBuiltinTools(r, { cwd: root });
    expect(r.list().sort()).toEqual([
      "bash",
      "edit_file",
      "find_files",
      "grep_files",
      "list_dir",
      "read_file",
      "write_file",
    ]);
  });

  it("exposes LLM-compatible schemas", () => {
    const r = new DynamicToolRegistry();
    registerBuiltinTools(r, { cwd: root });
    const schemas = r.asSchema();
    expect(schemas).toHaveLength(7);
    for (const s of schemas) {
      expect(s.type).toBe("function");
      expect(s.function.parameters).toHaveProperty("type", "object");
    }
  });
});
