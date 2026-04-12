import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { promises as fs } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { listDir } from "../../src/tools/ls.js";

async function tree(): Promise<{ root: string; clean: () => Promise<void> }> {
  const root = await mkdtemp(join(tmpdir(), "oni-ls-"));
  return { root, clean: () => rm(root, { recursive: true, force: true }) };
}

describe("list_dir", () => {
  let t: Awaited<ReturnType<typeof tree>>;
  beforeEach(async () => { t = await tree(); });
  afterEach(async () => { await t.clean(); });

  it("lists entries sorted with directories slash-suffixed", async () => {
    await fs.mkdir(join(t.root, "zdir"));
    await fs.writeFile(join(t.root, "alpha.txt"), "");
    await fs.writeFile(join(t.root, "beta.txt"), "");
    const r = await listDir({ path: t.root });
    expect(r.success).toBe(true);
    const body = r.output.split("\n").slice(1); // skip header
    expect(body).toEqual(["alpha.txt", "beta.txt", "zdir/"]);
  });

  it("honors limit + reports truncation in header", async () => {
    for (let i = 0; i < 10; i++) await fs.writeFile(join(t.root, `f${i}.txt`), "");
    const r = await listDir({ path: t.root, limit: 3 });
    expect(r.success).toBe(true);
    expect(r.output.split("\n").length).toBe(4); // header + 3 entries
    expect(r.output).toMatch(/truncated/);
  });

  it("ENOENT for missing path", async () => {
    const r = await listDir({ path: join(t.root, "nope") });
    expect(r.success).toBe(false);
    expect(r.error).toMatch(/not found|ENOENT/);
  });

  it("ENOTDIR when path is a file", async () => {
    const p = join(t.root, "f.txt");
    await fs.writeFile(p, "");
    const r = await listDir({ path: p });
    expect(r.success).toBe(false);
    expect(r.error).toMatch(/not a directory|ENOTDIR/);
  });

  it("defaults to cwd when path omitted", async () => {
    await fs.writeFile(join(t.root, "inside.txt"), "");
    const r = await listDir({ cwd: t.root });
    expect(r.success).toBe(true);
    expect(r.output).toContain("inside.txt");
  });

  it("never throws", async () => {
    await expect(listDir({ path: "\0invalid" })).resolves.toMatchObject({ success: false });
  });
});
