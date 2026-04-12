import { describe, expect, it } from "vitest";
import { validateAtomicity } from "../../src/tools/edit-atomicity.js";

describe("edit atomicity validator (S03)", () => {
  it("accepts a single pair with exactly one match", () => {
    const original = "alpha beta gamma";
    const res = validateAtomicity(original, [{ oldText: "beta", newText: "BETA" }]);
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.matches).toHaveLength(1);
      expect(res.matches[0]).toEqual({ index: 0, start: 6, end: 10 });
    }
  });

  it("accepts three non-overlapping pairs and returns matches in original-text order", () => {
    const original = "aaa BBB ccc DDD eee FFF ggg";
    const res = validateAtomicity(original, [
      { oldText: "BBB", newText: "1" },
      { oldText: "DDD", newText: "2" },
      { oldText: "FFF", newText: "3" },
    ]);
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.matches.map((m) => m.index)).toEqual([0, 1, 2]);
      expect(res.matches.map((m) => m.start)).toEqual([4, 12, 20]);
    }
  });

  it("rejects a pair with zero matches via ENO_MATCH", () => {
    const original = "alpha beta";
    const res = validateAtomicity(original, [{ oldText: "gamma", newText: "X" }]);
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.pair_errors).toHaveLength(1);
      expect(res.pair_errors[0]?.index).toBe(0);
      expect(res.pair_errors[0]?.error).toMatch(/ENO_MATCH/);
    }
  });

  it("rejects a pair with multiple matches via EAMBIGUOUS_MATCH and includes match_count", () => {
    const original = "foo foo foo";
    const res = validateAtomicity(original, [{ oldText: "foo", newText: "bar" }]);
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.pair_errors[0]?.error).toMatch(/EAMBIGUOUS_MATCH/);
      expect(res.pair_errors[0]?.match_count).toBe(3);
    }
  });

  it("rejects empty oldText via EEMPTY_OLD_TEXT", () => {
    const res = validateAtomicity("payload", [{ oldText: "", newText: "x" }]);
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.pair_errors[0]?.error).toMatch(/EEMPTY_OLD_TEXT/);
    }
  });

  it("rejects identical old/new pair via EIDENTICAL", () => {
    const res = validateAtomicity("payload", [{ oldText: "payload", newText: "payload" }]);
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.pair_errors[0]?.error).toMatch(/EIDENTICAL/);
    }
  });

  it("rejects overlapping ranges via EOVERLAP and reports both pair indices", () => {
    // "abcdef" — pair 0 matches "bcd" (1..4), pair 1 matches "cde" (2..5).
    const res = validateAtomicity("abcdef", [
      { oldText: "bcd", newText: "X" },
      { oldText: "cde", newText: "Y" },
    ]);
    expect(res.ok).toBe(false);
    if (!res.ok) {
      const codes = res.pair_errors.map((e) => e.error);
      expect(codes.some((c) => /EOVERLAP/.test(c))).toBe(true);
    }
  });

  it("accumulates multiple pair failures and reports each with its index", () => {
    const res = validateAtomicity("hello world", [
      { oldText: "missing", newText: "X" },
      { oldText: "hello", newText: "hello" },
    ]);
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.pair_errors).toHaveLength(2);
      expect(res.pair_errors.map((e) => e.index).sort()).toEqual([0, 1]);
    }
  });
});
