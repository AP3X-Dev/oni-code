import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { promises as fs } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { editFile, type EditFileContext } from "../../src/tools/edit.js";
import { __resetMutationQueueForTests } from "../../src/tools/mutation-queue.js";

async function tree(): Promise<{ root: string; clean: () => Promise<void> }> {
  const root = await mkdtemp(join(tmpdir(), "oni-edit-"));
  return { root, clean: () => rm(root, { recursive: true, force: true }) };
}

// S03 — direct-call tests use `freshness_mode: "off"` so the S03 freshness
// guard doesn't require a prior read_file. The full graph-integrated flow
// (strict mode, state-channel freshness) is exercised in
// test/integration/slice-03-edit-hardening.test.ts.
const OFF: EditFileContext = { freshness_mode: "off" };
const FUZZY_ON: EditFileContext = { freshness_mode: "off", allow_fuzzy: true };

describe("edit_file", () => {
  let t: Awaited<ReturnType<typeof tree>>;
  beforeEach(async () => {
    __resetMutationQueueForTests();
    t = await tree();
  });
  afterEach(async () => { await t.clean(); });

  it("applies a single exact-match edit", async () => {
    const p = join(t.root, "a.ts");
    await fs.writeFile(p, "const x = 1;\nconst y = 2;\n", "utf8");
    const r = await editFile(
      {
        path: p,
        edits: [{ old_text: "const x = 1;", new_text: "const x = 42;" }],
      },
      OFF,
    );
    expect(r.success).toBe(true);
    expect(await fs.readFile(p, "utf8")).toBe("const x = 42;\nconst y = 2;\n");
    const parsed = JSON.parse(r.output);
    expect(parsed.first_changed_line).toBe(1);
    expect(parsed.diff).toContain("-const x = 1;");
    expect(parsed.diff).toContain("+const x = 42;");
  });

  it("applies multiple non-overlapping edits together", async () => {
    const p = join(t.root, "m.ts");
    await fs.writeFile(p, "A\nB\nC\n", "utf8");
    const r = await editFile(
      {
        path: p,
        edits: [
          { old_text: "A", new_text: "alpha" },
          { old_text: "C", new_text: "charlie" },
        ],
      },
      OFF,
    );
    expect(r.success).toBe(true);
    expect(await fs.readFile(p, "utf8")).toBe("alpha\nB\ncharlie\n");
  });

  it("fuzzy match (opt-in): smart quotes, em-dash, nbsp normalized", async () => {
    const p = join(t.root, "fuzz.txt");
    // File uses curly quotes + en-dash + nbsp.
    await fs.writeFile(p, "say \u201chello\u201d \u2013 today\u00a0now\n", "utf8");
    const r = await editFile(
      {
        path: p,
        edits: [{ old_text: 'say "hello" - today now', new_text: "say BYE" }],
        allow_fuzzy: true,
      },
      FUZZY_ON,
    );
    expect(r.success).toBe(true);
    expect(await fs.readFile(p, "utf8")).toContain("say BYE");
    const parsed = JSON.parse(r.output);
    expect(parsed.normalizations_applied).toEqual(
      expect.arrayContaining(["smart_quotes"]),
    );
  });

  it("rejects empty old_text", async () => {
    const p = join(t.root, "e.txt");
    await fs.writeFile(p, "x", "utf8");
    const r = await editFile({ path: p, edits: [{ old_text: "", new_text: "y" }] }, OFF);
    expect(r.success).toBe(false);
    expect(r.error).toMatch(/empty|EEMPTY_OLD/);
  });

  it("rejects not-found old_text", async () => {
    const p = join(t.root, "nf.txt");
    await fs.writeFile(p, "hello\n", "utf8");
    const r = await editFile({ path: p, edits: [{ old_text: "bye", new_text: "x" }] }, OFF);
    expect(r.success).toBe(false);
    expect(r.error).toMatch(/not found|ENO_MATCH/);
  });

  it("rejects ambiguous (>=2 exact matches)", async () => {
    const p = join(t.root, "amb.txt");
    await fs.writeFile(p, "aa\naa\n", "utf8");
    const r = await editFile({ path: p, edits: [{ old_text: "aa", new_text: "bb" }] }, OFF);
    expect(r.success).toBe(false);
    expect(r.error).toMatch(/EAMBIGUOUS/);
  });

  it("rejects overlapping edits", async () => {
    const p = join(t.root, "ov.txt");
    await fs.writeFile(p, "hello world\n", "utf8");
    const r = await editFile(
      {
        path: p,
        edits: [
          { old_text: "hello world", new_text: "A" },
          { old_text: "world", new_text: "B" },
        ],
      },
      OFF,
    );
    expect(r.success).toBe(false);
    expect(r.error).toMatch(/EOVERLAP/);
  });

  it("handles BOM in file content (edit still succeeds)", async () => {
    const p = join(t.root, "bom.txt");
    await fs.writeFile(p, "\uFEFFalpha\nbeta\n", "utf8");
    const r = await editFile(
      { path: p, edits: [{ old_text: "alpha", new_text: "gamma" }] },
      OFF,
    );
    expect(r.success).toBe(true);
    const body = await fs.readFile(p, "utf8");
    // NOTE: S03 simplified the edit pipeline — BOM is not stripped separately;
    // oldText matching happens against raw bytes. BOM character may or may not
    // be preserved depending on whether the match straddles it. Here "alpha"
    // is past the BOM so BOM survives naturally.
    expect(body.charCodeAt(0)).toBe(0xfeff);
    expect(body).toContain("gamma");
  });

  it("preserves CRLF lines when edit targets exact-match content", async () => {
    const p = join(t.root, "crlf.txt");
    await fs.writeFile(p, "alpha\r\nbeta\r\n", "utf8");
    const r = await editFile(
      { path: p, edits: [{ old_text: "alpha", new_text: "ALPHA" }] },
      OFF,
    );
    expect(r.success).toBe(true);
    expect(await fs.readFile(p, "utf8")).toBe("ALPHA\r\nbeta\r\n");
  });

  it("returns unified diff with context", async () => {
    const p = join(t.root, "d.txt");
    await fs.writeFile(
      p,
      ["1", "2", "3", "FOUR", "5", "6", "7"].join("\n") + "\n",
      "utf8",
    );
    const r = await editFile(
      {
        path: p,
        edits: [{ old_text: "FOUR", new_text: "four" }],
      },
      OFF,
    );
    expect(r.success).toBe(true);
    const parsed = JSON.parse(r.output);
    expect(parsed.diff).toMatch(/@@/);
    expect(parsed.diff).toContain("-FOUR");
    expect(parsed.diff).toContain("+four");
    expect(parsed.first_changed_line).toBe(4);
  });

  it("never throws", async () => {
    await expect(
      editFile({ path: "", edits: [{ old_text: "a", new_text: "b" }] }, OFF),
    ).resolves.toMatchObject({
      success: false,
    });
  });
});
