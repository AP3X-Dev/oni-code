import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtemp, rm, readFile, writeFile, stat } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRollbackLedger } from "../src/rollback-ledger.js";

describe("RollbackLedger", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "oni-ledger-"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("append() records entries and entriesFor() returns them keyed by (agent_id, turn_index)", () => {
    const ledger = createRollbackLedger();
    ledger.append({
      agent_id: "a",
      turn_index: 1,
      tool: "edit_file",
      path: "/tmp/x",
      encoding: "utf8",
      pre_image: Buffer.from("hi"),
      pre_mtime: 1000,
    });
    ledger.append({
      agent_id: "a",
      turn_index: 2,
      tool: "edit_file",
      path: "/tmp/y",
      encoding: "utf8",
      pre_image: Buffer.from("bye"),
      pre_mtime: 2000,
    });

    const t1 = ledger.entriesFor("a", 1);
    expect(t1).toHaveLength(1);
    expect(t1[0]?.path).toBe("/tmp/x");
    const t2 = ledger.entriesFor("a", 2);
    expect(t2).toHaveLength(1);
    expect(t2[0]?.path).toBe("/tmp/y");
    expect(ledger.size()).toBe(2);
  });

  it("replay() restores file bytes and mtime best-effort", async () => {
    const file = join(dir, "sample.txt");
    await writeFile(file, "original content", "utf8");
    const stBefore = await stat(file);
    const preImage = await readFile(file);

    // Mutate the file "after" the ledger entry is appended.
    await writeFile(file, "mutated content", "utf8");

    const ledger = createRollbackLedger();
    ledger.append({
      agent_id: "a",
      turn_index: 1,
      tool: "edit_file",
      path: file,
      encoding: "utf8",
      pre_image: preImage,
      pre_mtime: stBefore.mtimeMs,
    });

    const paths = await ledger.replay("a", 1);
    expect(paths).toEqual([file]);

    const restored = await readFile(file, "utf8");
    expect(restored).toBe("original content");

    const stAfter = await stat(file);
    // Best-effort mtime restore: allow ±2s slack (windows fs can be coarse).
    expect(Math.abs(stAfter.mtimeMs - stBefore.mtimeMs)).toBeLessThan(2000);
  });

  it("replay() processes entries newest-first so later edits revert before earlier ones", async () => {
    const file = join(dir, "multi.txt");
    await writeFile(file, "v1", "utf8");
    const preV1 = await readFile(file);

    // Simulate two edits on the same file in the same turn.
    await writeFile(file, "v2", "utf8");
    const preV2 = await readFile(file);
    await writeFile(file, "v3", "utf8");

    const ledger = createRollbackLedger();
    // Append v1 first (older), then v2 (newer).
    ledger.append({
      agent_id: "a",
      turn_index: 1,
      tool: "edit_file",
      path: file,
      encoding: "utf8",
      pre_image: preV1,
      pre_mtime: 100,
    });
    ledger.append({
      agent_id: "a",
      turn_index: 1,
      tool: "edit_file",
      path: file,
      encoding: "utf8",
      pre_image: preV2,
      pre_mtime: 200,
    });

    await ledger.replay("a", 1);

    // newest-first replay: v2 pre-image written first, then v1 pre-image
    // overwrites — final content should be v1 (the original).
    const final = await readFile(file, "utf8");
    expect(final).toBe("v1");
  });

  it("over-cap entries are flagged and skipped during replay", async () => {
    const file = join(dir, "big.bin");
    await writeFile(file, "pre", "utf8");

    const ledger = createRollbackLedger({ maxBytesPerFile: 10 });
    // 100-byte pre-image exceeds 10-byte cap → over_cap flag set, pre_image null.
    ledger.append({
      agent_id: "a",
      turn_index: 1,
      tool: "edit_file",
      path: file,
      encoding: "utf8",
      pre_image: Buffer.alloc(100, 0x61),
      pre_mtime: 1,
    });

    const entries = ledger.entriesFor("a", 1);
    expect(entries).toHaveLength(1);
    expect(entries[0]?.over_cap).toBe(true);
    expect(entries[0]?.pre_image).toBeNull();

    // Mutate and replay — over-cap entry is skipped, file stays mutated.
    await writeFile(file, "mutated", "utf8");
    const paths = await ledger.replay("a", 1);
    expect(paths).toEqual([]); // no files restored
    const after = await readFile(file, "utf8");
    expect(after).toBe("mutated");
  });

  it("keyed isolation — replay under a different (agent_id, turn_index) leaves entries alone", async () => {
    const file = join(dir, "iso.txt");
    await writeFile(file, "original", "utf8");
    const preImage = await readFile(file);
    await writeFile(file, "mutated", "utf8");

    const ledger = createRollbackLedger();
    ledger.append({
      agent_id: "agent-A",
      turn_index: 1,
      tool: "edit_file",
      path: file,
      encoding: "utf8",
      pre_image: preImage,
      pre_mtime: 1,
    });

    // Replay a different agent / turn — no-op.
    const empty1 = await ledger.replay("agent-B", 1);
    expect(empty1).toEqual([]);
    const empty2 = await ledger.replay("agent-A", 2);
    expect(empty2).toEqual([]);

    const stillMutated = await readFile(file, "utf8");
    expect(stillMutated).toBe("mutated");

    // Now the correct key restores.
    const paths = await ledger.replay("agent-A", 1);
    expect(paths).toEqual([file]);
    const restored = await readFile(file, "utf8");
    expect(restored).toBe("original");
  });

  it("'absent' entry reverts a file creation by unlinking", async () => {
    const file = join(dir, "created.txt");
    await writeFile(file, "freshly-created", "utf8");

    const ledger = createRollbackLedger();
    ledger.append({
      agent_id: "a",
      turn_index: 1,
      tool: "write_file",
      path: file,
      encoding: "absent",
      pre_image: null,
      pre_mtime: null,
    });

    await ledger.replay("a", 1);
    expect(existsSync(file)).toBe(false);
  });

  it("clear() removes entries for the given (agent_id, turn_index)", () => {
    const ledger = createRollbackLedger();
    ledger.append({
      agent_id: "a",
      turn_index: 1,
      tool: "edit_file",
      path: "/tmp/x",
      encoding: "utf8",
      pre_image: Buffer.from(""),
      pre_mtime: 1,
    });
    ledger.append({
      agent_id: "a",
      turn_index: 2,
      tool: "edit_file",
      path: "/tmp/y",
      encoding: "utf8",
      pre_image: Buffer.from(""),
      pre_mtime: 1,
    });
    ledger.clear("a", 1);
    expect(ledger.entriesFor("a", 1)).toHaveLength(0);
    expect(ledger.entriesFor("a", 2)).toHaveLength(1);
    ledger.clear(); // full clear
    expect(ledger.size()).toBe(0);
  });
});
