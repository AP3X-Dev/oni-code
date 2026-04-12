import { describe, expect, it } from "vitest";
import { createLoopDetector } from "../src/loop-detector.js";

/**
 * Unit tests for the divergence detector (S01). Covers PRP FR-9..FR-13 +
 * spec §Tests #7-11.
 */
describe("LoopDetector", () => {
  const opts = {
    windowSize: 6,
    repeatThreshold: 3,
    readOnlyTools: new Set(["read_file", "grep", "glob", "find", "ls"]),
  } as const;

  it("produces a stable hash regardless of key order", () => {
    const d = createLoopDetector(opts);
    const a = d.observe("bash", { cmd: "ls", cwd: "/tmp" });
    d.reset();
    const b = d.observe("bash", { cwd: "/tmp", cmd: "ls" });
    expect(a.hash).toBe(b.hash);
  });

  it("sliding window evicts oldest entries once full", () => {
    const d = createLoopDetector(opts);
    // Fill the window with distinct hashes so an early one is evicted.
    d.observe("bash", { cmd: "a" });
    d.observe("bash", { cmd: "b" });
    d.observe("bash", { cmd: "c" });
    d.observe("bash", { cmd: "d" });
    d.observe("bash", { cmd: "e" });
    d.observe("bash", { cmd: "f" });
    // Seven more distinct → now every slot holds a fresh value.
    d.observe("bash", { cmd: "g" });
    // The early "a" is gone; repeating it twice should NOT trigger.
    const r1 = d.observe("bash", { cmd: "a" });
    expect(r1.repeated).toBe(false);
    const r2 = d.observe("bash", { cmd: "a" });
    expect(r2.repeated).toBe(false);
  });

  it("threshold semantics — 2 identical is not repeated; 3rd triggers", () => {
    const d = createLoopDetector(opts);
    const a = d.observe("bash", { cmd: "go" });
    expect(a.repeated).toBe(false);
    const b = d.observe("bash", { cmd: "go" });
    expect(b.repeated).toBe(false);
    const c = d.observe("bash", { cmd: "go" });
    expect(c.repeated).toBe(true);
  });

  it("read-only tools never trigger and never occupy window slots", () => {
    const d = createLoopDetector(opts);
    for (let i = 0; i < 10; i++) {
      const r = d.observe("read_file", { path: `/tmp/${i}` });
      expect(r.repeated).toBe(false);
    }
    // Window is still empty — a first non-read-only observation can't be repeated.
    const r = d.observe("bash", { cmd: "x" });
    expect(r.repeated).toBe(false);
  });

  it("reset clears window state", () => {
    const d = createLoopDetector(opts);
    d.observe("bash", { cmd: "k" });
    d.observe("bash", { cmd: "k" });
    d.reset();
    const r = d.observe("bash", { cmd: "k" });
    expect(r.repeated).toBe(false);
  });
});
