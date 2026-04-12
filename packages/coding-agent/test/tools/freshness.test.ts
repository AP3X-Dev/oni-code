import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtemp, rm, writeFile, stat, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import {
  captureFreshness,
  verifyFreshness,
  freshnessKey,
} from "../../src/tools/freshness.js";

describe("freshness helper (S03)", () => {
  let root: string;
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "oni-s03-fresh-"));
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  describe("freshnessKey", () => {
    it("combines agent_id and absolute path with a colon", () => {
      expect(freshnessKey("agent-A", "/abs/path/file.ts")).toBe("agent-A:/abs/path/file.ts");
    });
  });

  describe("captureFreshness", () => {
    it("computes sha256 of full file bytes and returns mtime + at", async () => {
      const p = join(root, "a.txt");
      await writeFile(p, "hello world", "utf8");
      const before = Date.now();
      const { entry } = await captureFreshness(p, "agent-A", 1024 * 1024);
      const after = Date.now();
      const expectedSha = createHash("sha256").update(Buffer.from("hello world", "utf8")).digest("hex");
      expect(entry.sha256).toBe(expectedSha);
      expect(entry.agent_id).toBe("agent-A");
      expect(entry.mtime).toBeGreaterThan(0);
      expect(entry.at).toBeGreaterThanOrEqual(before);
      expect(entry.at).toBeLessThanOrEqual(after);
      expect(entry.over_cap).toBeFalsy();
    });

    it("sets over_cap=true and empty sha when file exceeds maxBytes", async () => {
      const p = join(root, "big.txt");
      await writeFile(p, "A".repeat(2048), "utf8");
      const { entry } = await captureFreshness(p, "agent-A", 1024);
      expect(entry.over_cap).toBe(true);
      expect(entry.sha256).toBe("");
      expect(entry.mtime).toBeGreaterThan(0);
    });
  });

  describe("verifyFreshness", () => {
    it("returns ok:true for a matching entry", async () => {
      const p = join(root, "b.txt");
      await writeFile(p, "payload", "utf8");
      const { entry } = await captureFreshness(p, "agent-A", 1024 * 1024);
      const res = await verifyFreshness(entry, p, 1024 * 1024);
      expect(res).toEqual({ ok: true, kind: "fresh" });
    });

    it("returns no_read when entry is undefined", async () => {
      const p = join(root, "c.txt");
      await writeFile(p, "x", "utf8");
      const res = await verifyFreshness(undefined, p, 1024 * 1024);
      expect(res).toEqual({ ok: false, kind: "no_read" });
    });

    it("returns mtime_drift when mtime changed on disk", async () => {
      const p = join(root, "d.txt");
      await writeFile(p, "seed", "utf8");
      const { entry } = await captureFreshness(p, "agent-A", 1024 * 1024);
      // Force a different mtime without changing contents.
      const future = new Date(Date.now() + 5_000);
      await utimes(p, future, future);
      const res = await verifyFreshness(entry, p, 1024 * 1024);
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.kind).toBe("mtime_drift");
    });

    it("returns hash_drift when mtime matches but bytes differ", async () => {
      const p = join(root, "e.txt");
      await writeFile(p, "original", "utf8");
      const st = await stat(p);
      const { entry } = await captureFreshness(p, "agent-A", 1024 * 1024);
      // Change content then force the entry's exact mtime back so only the hash drifts.
      // (utimes has ms precision at best — set the stored mtimeMs deliberately
      // via entry.mtime so the check compares the same float on both sides.)
      await writeFile(p, "modified", "utf8");
      await utimes(p, st.atime, new Date(entry.mtime));
      // Overwrite entry.mtime to match whatever the filesystem rounded to.
      const afterSt = await stat(p);
      entry.mtime = afterSt.mtimeMs;
      const res = await verifyFreshness(entry, p, 1024 * 1024);
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.kind).toBe("hash_drift");
    });

    it("over_cap entry passes when mtime matches (sha skipped)", async () => {
      const p = join(root, "big2.txt");
      await writeFile(p, "B".repeat(2048), "utf8");
      const { entry } = await captureFreshness(p, "agent-A", 1024);
      expect(entry.over_cap).toBe(true);
      const res = await verifyFreshness(entry, p, 1024);
      expect(res).toEqual({ ok: true, kind: "fresh" });
    });
  });
});
