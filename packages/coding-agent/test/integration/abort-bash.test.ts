import { describe, expect, it } from "vitest";
import { BashController } from "../../src/tools/bash.js";

/**
 * Integration test for Item #4a: `abort_bash` must kill an in-flight bash
 * call even when the caller did not supply an AbortSignal. Pre-fix:
 * `BashController` had no external abort surface — the only way to cancel
 * was to pass a signal at exec() time, and the RPC `abort_bash` hook had no
 * runtime wiring at all.
 *
 * Fix: BashController gains `abortCurrent()`. Internal controller chains
 * with any caller-supplied signal via AbortSignal.any(), so either source
 * can cancel the live child process.
 */

describe("BashController.abortCurrent() (Item #4a)", () => {
  it("aborts an in-flight exec() that was called without a caller signal", async () => {
    const bc = new BashController();
    // Fire a 10s sleep in the background; abort it after 100ms.
    const p = bc.exec({ command: "sleep 10", timeout_ms: 15_000 });
    await new Promise((r) => setTimeout(r, 100));
    bc.abortCurrent();

    const result = (await p) as { success: boolean; output: string };
    const payload = JSON.parse(result.output) as { cancelled: boolean; exit_code: number | null };
    expect(payload.cancelled).toBe(true);
    expect(result.success).toBe(false);
  }, 20_000);

  it("abortCurrent() is a no-op when no exec is in flight", () => {
    const bc = new BashController();
    // Does not throw.
    bc.abortCurrent();
  });

  it("caller-supplied signal still works (no regression) — internal controller composes", async () => {
    const bc = new BashController();
    const external = new AbortController();
    const p = bc.exec({ command: "sleep 10", timeout_ms: 15_000, signal: external.signal });
    await new Promise((r) => setTimeout(r, 100));
    external.abort();

    const result = (await p) as { success: boolean; output: string };
    const payload = JSON.parse(result.output) as { cancelled: boolean };
    expect(payload.cancelled).toBe(true);
  }, 20_000);
});
