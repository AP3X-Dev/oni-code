import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { promises as fs } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readFile } from "../../src/tools/read.js";

async function tree(): Promise<{ root: string; clean: () => Promise<void> }> {
  const root = await mkdtemp(join(tmpdir(), "oni-read-"));
  return { root, clean: () => rm(root, { recursive: true, force: true }) };
}

describe("read_file", () => {
  let t: Awaited<ReturnType<typeof tree>>;
  beforeEach(async () => { t = await tree(); });
  afterEach(async () => { await t.clean(); });

  it("returns line-numbered output for a small file", async () => {
    const p = join(t.root, "a.txt");
    await fs.writeFile(p, "alpha\nbeta\ngamma\n", "utf8");
    const r = await readFile({ path: p });
    expect(r.success).toBe(true);
    // Line numbers with cat -n style prefix: "   1\talpha"
    expect(r.output).toContain("   1\talpha");
    expect(r.output).toContain("   2\tbeta");
    expect(r.output).toContain("   3\tgamma");
  });

  it("offset + limit slice (1-indexed)", async () => {
    const p = join(t.root, "big.txt");
    const lines = Array.from({ length: 20 }, (_, i) => `line-${i + 1}`);
    await fs.writeFile(p, lines.join("\n") + "\n", "utf8");
    const r = await readFile({ path: p, offset: 5, limit: 3 });
    expect(r.success).toBe(true);
    expect(r.output).toMatch(/\s*5\tline-5/);
    expect(r.output).toMatch(/\s*6\tline-6/);
    expect(r.output).toMatch(/\s*7\tline-7/);
    expect(r.output).not.toMatch(/line-8/);
  });

  it("file-not-found → structured error", async () => {
    const r = await readFile({ path: join(t.root, "no-such.txt") });
    expect(r.success).toBe(false);
    expect(r.error).toMatch(/not found|ENOENT/);
  });

  it("offset beyond EOF → structured error", async () => {
    const p = join(t.root, "short.txt");
    await fs.writeFile(p, "one\ntwo\n", "utf8");
    const r = await readFile({ path: p, offset: 99 });
    expect(r.success).toBe(false);
    expect(r.error).toMatch(/beyond EOF|EOFFSET/);
  });

  it("line-too-large-for-byte-limit error suggests a bash sed command", async () => {
    const p = join(t.root, "huge.txt");
    // 1 line of ~100KB — far over the 50KB cap.
    const big = "x".repeat(100_000);
    await fs.writeFile(p, big + "\n", "utf8");
    const r = await readFile({ path: p });
    expect(r.success).toBe(false);
    expect(r.error).toMatch(/sed -n/);
  });

  it("image files refused in v1", async () => {
    const p = join(t.root, "img.png");
    // PNG magic bytes
    await fs.writeFile(p, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]));
    const r = await readFile({ path: p });
    expect(r.success).toBe(false);
    expect(r.error).toMatch(/image/i);
  });

  it("resolves relative path against cwd", async () => {
    const p = join(t.root, "rel.txt");
    await fs.writeFile(p, "hello\n", "utf8");
    const r = await readFile({ path: "rel.txt", cwd: t.root });
    expect(r.success).toBe(true);
    expect(r.output).toContain("hello");
  });

  it("never throws (tool error contract)", async () => {
    await expect(readFile({ path: "" })).resolves.toMatchObject({ success: false });
  });
});
