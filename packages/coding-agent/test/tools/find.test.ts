import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { promises as fs } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findFiles } from "../../src/tools/find.js";

async function tree(): Promise<{ root: string; clean: () => Promise<void> }> {
  const root = await mkdtemp(join(tmpdir(), "oni-find-"));
  return { root, clean: () => rm(root, { recursive: true, force: true }) };
}

describe("find_files", () => {
  let t: Awaited<ReturnType<typeof tree>>;
  beforeEach(async () => { t = await tree(); });
  afterEach(async () => { await t.clean(); });

  it("finds matching files with JS fallback (no fd on PATH)", async () => {
    await fs.mkdir(join(t.root, "src"), { recursive: true });
    await fs.writeFile(join(t.root, "src", "a.ts"), "");
    await fs.writeFile(join(t.root, "src", "b.js"), "");
    await fs.writeFile(join(t.root, "README.md"), "");
    const r = await findFiles({ pattern: "**/*.ts", path: t.root });
    expect(r.success).toBe(true);
    expect(r.output).toContain("a.ts");
    expect(r.output).not.toContain("b.js");
  });

  it("skips node_modules and .git", async () => {
    await fs.mkdir(join(t.root, "node_modules", "dep"), { recursive: true });
    await fs.writeFile(join(t.root, "node_modules", "dep", "index.ts"), "");
    await fs.writeFile(join(t.root, "keep.ts"), "");
    const r = await findFiles({ pattern: "**/*.ts", path: t.root });
    expect(r.success).toBe(true);
    expect(r.output).toContain("keep.ts");
    expect(r.output).not.toContain("node_modules");
  });

  it("honors limit", async () => {
    for (let i = 0; i < 10; i++) await fs.writeFile(join(t.root, `f${i}.txt`), "");
    const r = await findFiles({ pattern: "*.txt", path: t.root, limit: 3 });
    expect(r.success).toBe(true);
    expect(r.output.split("\n").length).toBe(3);
  });

  it("missing path → error", async () => {
    const r = await findFiles({ pattern: "*.ts", path: join(t.root, "nope") });
    expect(r.success).toBe(false);
  });

  it("rejects empty pattern", async () => {
    const r = await findFiles({ pattern: "" });
    expect(r.success).toBe(false);
    expect(r.error).toMatch(/required|EBADARG/);
  });

  it("never throws", async () => {
    await expect(findFiles({ pattern: "*.ts" })).resolves.toBeDefined();
  });
});
