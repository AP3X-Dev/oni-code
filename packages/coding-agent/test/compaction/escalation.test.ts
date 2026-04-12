import { describe, expect, it } from "vitest";
import {
  applyEscalation,
  shouldAbort,
} from "../../src/compaction-escalation.js";

/**
 * S08 — pure-helper tests for the escalation ladder.
 */
describe("applyEscalation", () => {
  const steps: [number, number, number] = [1.0, 0.75, 0.5];

  it("returns base unchanged at level 0 (no overflow yet)", () => {
    expect(applyEscalation(8000, 0, steps)).toBe(8000);
  });

  it("returns base * steps[0] at level 1", () => {
    expect(applyEscalation(8000, 1, steps)).toBe(8000);
  });

  it("returns base * steps[1] at level 2 (first escalation)", () => {
    expect(applyEscalation(8000, 2, steps)).toBe(6000);
  });

  it("returns base * steps[2] at level 3 (second escalation)", () => {
    expect(applyEscalation(8000, 3, steps)).toBe(4000);
  });

  it("floors to integer tokens", () => {
    // base = 10001, level 2, steps[1] = 0.75 → 7500.75 → 7500
    expect(applyEscalation(10001, 2, steps)).toBe(7500);
  });
});

describe("shouldAbort", () => {
  it("returns false for levels 0..3", () => {
    expect(shouldAbort(0)).toBe(false);
    expect(shouldAbort(1)).toBe(false);
    expect(shouldAbort(2)).toBe(false);
    expect(shouldAbort(3)).toBe(false);
  });

  it("returns true when level exceeds 3", () => {
    // level 4 would be the third escalation past the ladder — abort.
    expect(shouldAbort(4 as unknown as 3)).toBe(true);
  });
});
