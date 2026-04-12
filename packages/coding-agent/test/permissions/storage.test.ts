import { describe, expect, it, beforeEach, afterEach } from "vitest";
import { mkdtemp, rm, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPermissionStorage } from "../../src/permissions/storage.js";
import type { Rule } from "../../src/types.js";

let root: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "oni-s05-storage-"));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

function rule(id: string, over: Partial<Rule> = {}): Rule {
  return {
    id,
    effect: "allow",
    source: "local",
    ...over,
  };
}

describe("S05 — permission storage", () => {
  it("load on missing file returns []", async () => {
    const s = createPermissionStorage(join(root, ".oni", "permissions.json"));
    expect(await s.load()).toEqual([]);
  });

  it("append + load roundtrip", async () => {
    const path = join(root, ".oni", "permissions.json");
    const s = createPermissionStorage(path);
    const r1 = rule("r-a", { tool: "read_file", reason: "test-a" });
    const r2 = rule("r-b", { tool: "bash", reason: "test-b" });
    await s.append(r1);
    await s.append(r2);
    const loaded = await s.load();
    expect(loaded.map((r) => r.id)).toEqual(["r-a", "r-b"]);
    // Schema version present
    const raw = JSON.parse(await readFile(path, "utf8"));
    expect(raw.version).toBe(1);
    expect(Array.isArray(raw.rules)).toBe(true);
  });

  it("remove returns true when found, false when not", async () => {
    const s = createPermissionStorage(join(root, ".oni", "permissions.json"));
    await s.append(rule("r-a"));
    await s.append(rule("r-b"));
    expect(await s.remove("r-a")).toBe(true);
    const rest = await s.load();
    expect(rest.map((r) => r.id)).toEqual(["r-b"]);
    expect(await s.remove("no-such")).toBe(false);
  });

  it("append is atomic (no temp file left behind on success)", async () => {
    const path = join(root, ".oni", "permissions.json");
    const s = createPermissionStorage(path);
    await s.append(rule("r-a"));
    const fs = await import("node:fs/promises");
    const dir = await fs.readdir(join(root, ".oni"));
    // Only the target file should remain (no `.tmp` siblings).
    expect(dir.some((f) => f.endsWith(".tmp"))).toBe(false);
  });

  it("clear removes all rules", async () => {
    const s = createPermissionStorage(join(root, ".oni", "permissions.json"));
    await s.append(rule("r-a"));
    await s.append(rule("r-b"));
    await s.clear();
    expect(await s.load()).toEqual([]);
  });
});
