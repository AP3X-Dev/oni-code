/**
 * S14 T3 — Scratchpad tool wrappers. Tools read `coordinator_id` from
 * caller-supplied metadata at invocation time, resolve the Scratchpad via
 * deps.resolveScratchpad, then do the op.
 */
import { describe, expect, it } from "vitest";
import {
  makeScratchpadReadTool,
  makeScratchpadWriteTool,
  makeScratchpadAppendTool,
  makeScratchpadDeleteTool,
} from "../../src/tools/scratchpad.js";
import { Scratchpad } from "../../src/subagent/scratchpad.js";

describe("S14 T3 — scratchpad tools", () => {
  function harness(opts?: { allowWrite?: boolean; coordId?: string | null }) {
    const allow = opts?.allowWrite ?? true;
    const coordId = opts?.coordId === null ? null : opts?.coordId ?? "coord-1";
    const sp = coordId === null
      ? null
      : new Scratchpad({ coordinator_id: coordId, max_bytes: 10_000, max_keys: 32 });
    const deps = {
      resolveCoordinatorId: () => coordId,
      resolveScratchpad: (id: string) => (id === coordId && sp ? sp : null),
      allowWorkerWrite: () => allow,
    };
    return {
      sp,
      read: makeScratchpadReadTool(deps),
      write: makeScratchpadWriteTool(deps),
      append: makeScratchpadAppendTool(deps),
      del: makeScratchpadDeleteTool(deps),
    };
  }

  it("ScratchpadWrite + ScratchpadRead round-trip; structured metadata returned", async () => {
    const h = harness();
    const w = await h.write({ key: "plan", value: "P1" });
    expect(w.success).toBe(true);
    const r = await h.read({ key: "plan" });
    expect(r.success).toBe(true);
    expect(r.output).toContain("P1");
  });

  it("ScratchpadWrite blocked when allow_worker_scratchpad_write is false", async () => {
    const h = harness({ allowWrite: false });
    const w = await h.write({ key: "x", value: "y" });
    expect(w.success).toBe(false);
    expect(w.error).toMatch(/ESCRATCHPAD_WRITE_DENIED/);
    expect(h.sp?.read("x")).toBeUndefined();
  });

  it("missing coordinator_id → ESCRATCHPAD_NO_COORDINATOR on all ops", async () => {
    const h = harness({ coordId: null });
    for (const op of [
      () => h.read({}),
      () => h.write({ key: "k", value: "v" }),
      () => h.append({ key: "k", value: "v" }),
      () => h.del({ key: "k" }),
    ]) {
      const r = await op();
      expect(r.success).toBe(false);
      expect(r.error).toMatch(/ESCRATCHPAD_NO_COORDINATOR/);
    }
  });

  it("ScratchpadAppend + ScratchpadDelete happy paths", async () => {
    const h = harness();
    await h.append({ key: "log", value: "hello " });
    await h.append({ key: "log", value: "world" });
    const r = await h.read({ key: "log" });
    expect(r.output).toContain("hello world");
    const d = await h.del({ key: "log" });
    expect(d.success).toBe(true);
    const r2 = await h.read({ key: "log" });
    expect(r2.output).toContain("undefined");
  });
});
