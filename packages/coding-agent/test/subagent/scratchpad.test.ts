/**
 * S14 T2 — Scratchpad core data structure. Size-capped in-memory Map,
 * one per coordinator_id. Reads always succeed; writes throw on cap.
 */
import { describe, expect, it } from "vitest";
import { Scratchpad, ScratchpadError } from "../../src/subagent/scratchpad.js";

describe("S14 T2 — Scratchpad", () => {
  it("read/write round-trip; snapshot returns shallow copy", () => {
    const sp = new Scratchpad({ coordinator_id: "c1", max_bytes: 1000, max_keys: 16 });
    sp.write("plan", "step 1: research");
    expect(sp.read("plan")).toBe("step 1: research");
    const snap = sp.snapshot() as Record<string, string>;
    expect(snap.plan).toBe("step 1: research");
    // Full snapshot via read() without key
    const full = sp.read() as Record<string, string>;
    expect(full).toEqual({ plan: "step 1: research" });
    // Mutating snapshot should not affect scratchpad
    (snap as Record<string, string>).plan = "hacked";
    expect(sp.read("plan")).toBe("step 1: research");
  });

  it("append concatenates; creates key when absent", () => {
    const sp = new Scratchpad({ coordinator_id: "c1", max_bytes: 1000, max_keys: 16 });
    sp.append("log", "a");
    sp.append("log", "b");
    sp.append("log", "c");
    expect(sp.read("log")).toBe("abc");
  });

  it("overflow throws ESCRATCHPAD_OVERFLOW and leaves state unchanged", () => {
    const sp = new Scratchpad({ coordinator_id: "c1", max_bytes: 20, max_keys: 16 });
    sp.write("k", "hello");
    expect(sp.size().bytes).toBeGreaterThan(0);
    const before = sp.size().bytes;
    try {
      sp.write("k2", "x".repeat(100));
      expect.fail("expected overflow");
    } catch (e) {
      expect(e).toBeInstanceOf(ScratchpadError);
      expect((e as ScratchpadError).code).toBe("ESCRATCHPAD_OVERFLOW");
    }
    expect(sp.size().bytes).toBe(before);
    expect(sp.read("k")).toBe("hello");
    expect(sp.read("k2")).toBeUndefined();
  });

  it("key cap enforced; delete reclaims", () => {
    const sp = new Scratchpad({ coordinator_id: "c1", max_bytes: 1000, max_keys: 2 });
    sp.write("a", "1");
    sp.write("b", "2");
    expect(() => sp.write("c", "3")).toThrow(/ESCRATCHPAD_KEY_LIMIT/);
    expect(sp.delete("a")).toBe(true);
    expect(sp.delete("a")).toBe(false);
    sp.write("c", "3");
    expect(sp.read("c")).toBe("3");
  });

  it("append respects overflow cap", () => {
    const sp = new Scratchpad({ coordinator_id: "c1", max_bytes: 10, max_keys: 8 });
    sp.write("k", "short");
    expect(() => sp.append("k", "x".repeat(50))).toThrow(/ESCRATCHPAD_OVERFLOW/);
    expect(sp.read("k")).toBe("short");
  });
});
