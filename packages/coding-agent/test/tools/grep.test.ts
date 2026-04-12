import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { promises as fs } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { grepFiles } from "../../src/tools/grep.js";

function hasRg(): boolean {
  try {
    const r = spawnSync("rg", ["--version"]);
    return r.status === 0;
  } catch {
    return false;
  }
}

async function tree(): Promise<{ root: string; clean: () => Promise<void> }> {
  const root = await mkdtemp(join(tmpdir(), "oni-grep-"));
  return { root, clean: () => rm(root, { recursive: true, force: true }) };
}

describe("grep_files", () => {
  let t: Awaited<ReturnType<typeof tree>>;
  beforeEach(async () => { t = await tree(); });
  afterEach(async () => { await t.clean(); });

  it("returns a structured install-hint when rg is missing, or a result when present", async () => {
    const p = join(t.root, "a.txt");
    await fs.writeFile(p, "hello world\n");
    const r = await grepFiles({ pattern: "hello", path: t.root });
    if (hasRg()) {
      expect(r.success).toBe(true);
      expect(r.output).toContain("hello");
    } else {
      expect(r.success).toBe(false);
      expect(r.error).toMatch(/ripgrep|rg|ERG_NOT_FOUND/i);
      expect(r.error).toMatch(/install|https:/i);
    }
  });

  it("rejects empty pattern", async () => {
    const r = await grepFiles({ pattern: "", path: t.root });
    expect(r.success).toBe(false);
    expect(r.error).toMatch(/required|EBADARG/);
  });

  it("never throws", async () => {
    await expect(grepFiles({ pattern: "x" })).resolves.toBeDefined();
  });
});
