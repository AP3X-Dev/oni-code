import { describe, expect, it } from "vitest";
import { makeTimer } from "../src/timing.js";

describe("makeTimer", () => {
  it("emits to the sink when enabled:true", async () => {
    const lines: string[] = [];
    const timer = makeTimer({
      sink: { write: (s) => void lines.push(s) },
      enabled: true,
    });
    const stop = timer.start("some_phase");
    await new Promise((r) => setTimeout(r, 5));
    const row = stop();
    expect(row.phase).toBe("some_phase");
    expect(row.durationMs).toBeGreaterThanOrEqual(0);
    expect(lines.length).toBe(1);
    expect(lines[0]).toMatch(/\[timing\] some_phase \d+ms\n/);
  });

  it("is silent when enabled:false", () => {
    const lines: string[] = [];
    const timer = makeTimer({
      sink: { write: (s) => void lines.push(s) },
      enabled: false,
    });
    const stop = timer.start("x");
    stop();
    expect(lines).toEqual([]);
  });

  it("returns the timing row even when disabled (for programmatic use)", () => {
    const timer = makeTimer({ enabled: false });
    const row = timer.start("x")();
    expect(row.phase).toBe("x");
    expect(typeof row.durationMs).toBe("number");
  });

  it("enabled flag is exposed on the timer", () => {
    expect(makeTimer({ enabled: true }).enabled).toBe(true);
    expect(makeTimer({ enabled: false }).enabled).toBe(false);
  });
});
