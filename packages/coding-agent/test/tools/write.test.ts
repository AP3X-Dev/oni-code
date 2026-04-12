import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { promises as fs } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeFile } from "../../src/tools/write.js";
import { __resetMutationQueueForTests } from "../../src/tools/mutation-queue.js";

async function tree(): Promise<{ root: string; clean: () => Promise<void> }> {
  const root = await mkdtemp(join(tmpdir(), "oni-write-"));
  return { root, clean: () => rm(root, { recursive: true, force: true }) };
}

describe("write_file", () => {
  let t: Awaited<ReturnType<typeof tree>>;
  beforeEach(async () => {
    __resetMutationQueueForTests();
    t = await tree();
  });
  afterEach(async () => {
    await t.clean();
  });

  it("writes content + returns byte count", async () => {
    const p = join(t.root, "out.txt");
    const r = await writeFile({ path: p, content: "hello\n" });
    expect(r.success).toBe(true);
    const parsed = JSON.parse(r.output);
    expect(parsed.bytes_written).toBe(6);
    expect(await fs.readFile(p, "utf8")).toBe("hello\n");
  });

  it("creates parent dirs recursively", async () => {
    const p = join(t.root, "a", "b", "c", "deep.txt");
    const r = await writeFile({ path: p, content: "deep" });
    expect(r.success).toBe(true);
    expect(await fs.readFile(p, "utf8")).toBe("deep");
  });

  it("overwrites existing file", async () => {
    const p = join(t.root, "o.txt");
    await fs.writeFile(p, "old", "utf8");
    const r = await writeFile({ path: p, content: "new" });
    expect(r.success).toBe(true);
    expect(await fs.readFile(p, "utf8")).toBe("new");
  });

  it("resolves relative path against cwd", async () => {
    const r = await writeFile({ path: "rel.txt", content: "y", cwd: t.root });
    expect(r.success).toBe(true);
    expect(await fs.readFile(join(t.root, "rel.txt"), "utf8")).toBe("y");
  });

  it("per-realpath mutation queue serializes concurrent writes to same path", async () => {
    const p = join(t.root, "race.txt");
    // Create file so realpath resolves the same for every call.
    await fs.writeFile(p, "", "utf8");
    const [a, b, c] = await Promise.all([
      writeFile({ path: p, content: "A" }),
      writeFile({ path: p, content: "B" }),
      writeFile({ path: p, content: "C" }),
    ]);
    expect(a.success && b.success && c.success).toBe(true);
    // Final contents must be exactly one of A/B/C — never a torn mix.
    const final = await fs.readFile(p, "utf8");
    expect(["A", "B", "C"]).toContain(final);
  });

  it("never throws on bad args (tool error contract)", async () => {
    await expect(writeFile({ path: "", content: "x" })).resolves.toMatchObject({ success: false });
    await expect(
      writeFile({ path: "/x", content: undefined as unknown as string }),
    ).resolves.toMatchObject({ success: false });
  });
});
