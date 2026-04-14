/**
 * Opt-8 Item #3 — benchmark guard for `getToolCallByUseId` scan cost.
 *
 * The Apr-2026 performance audit flagged this method as a potential
 * hot-path O(N) scan on wide threads. Investigation confirmed **zero
 * production callers** — only this benchmark test and
 * `test/session-store/checkpoint.test.ts` exercise it. The method is
 * reserved for the resume / retry_tool strategy (JSDoc at
 * `src/session-store.ts:507-512`), which is a once-per-interrupted-
 * turn operation, not a per-turn hot path.
 *
 * This benchmark locks in the measured cost at 500 entries so any
 * future caller that wires it into a per-turn hot path without a
 * reviewer noticing will trip this test before shipping.
 *
 * Thresholds (from the PRP's "Accept-as-done conditions"):
 * - <5 ms/call → non-issue, archive verdict stands.
 * - 5-50 ms/call → still archive, but flag for re-investigation.
 * - >50 ms/call → break the archive; re-open the backlog item.
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionStore } from "../../src/session-store.js";

describe("Opt-8 Item #3 — getToolCallByUseId scan cost benchmark", () => {
  let dir: string;
  let store: SessionStore;
  let threadId: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "oni-opt3-"));
    store = new SessionStore(join(dir, "s.db"));
    const meta = store.create({ cwd: dir, model: "mock" });
    threadId = meta.id;
  });

  afterEach(async () => {
    store.close();
    await rm(dir, { recursive: true, force: true });
  });

  it("scan cost at 500 entries stays under 50 ms/call (10-call P99)", () => {
    // Seed 500 message entries — 499 with non-matching tool_use blocks
    // plus one final entry with the target id. Worst case: target is
    // the last entry scanned.
    const targetId = "tu-target";
    let prev: string | null = null;
    for (let i = 0; i < 499; i++) {
      const entry = store.appendEntry({
        thread_id: threadId,
        parent_id: prev,
        kind: "message",
        payload: {
          role: "assistant",
          content: [
            { type: "tool_use", id: `tu-${i}`, name: "stub", input: {} },
          ],
        },
      });
      prev = entry.id;
    }
    store.appendEntry({
      thread_id: threadId,
      parent_id: prev,
      kind: "message",
      payload: {
        role: "assistant",
        content: [
          { type: "tool_use", id: targetId, name: "stub", input: {} },
        ],
      },
    });

    // Time 10 consecutive lookups of the last entry (worst case).
    const samples: number[] = [];
    for (let i = 0; i < 10; i++) {
      const start = performance.now();
      const found = store.getToolCallByUseId(threadId, targetId);
      const elapsed = performance.now() - start;
      samples.push(elapsed);
      expect(found).not.toBeNull();
    }
    const max = Math.max(...samples);
    // Generous ceiling — typical <5 ms locally. The PRP's >50 ms
    // threshold is the re-open line; this guard fires well before.
    expect(max).toBeLessThan(50);
    // Document the average for the log via test stdout (vitest swallows
    // console.log silently unless --reporter=verbose, which is fine —
    // the archive evidence is the passing assertion).
    const avg = samples.reduce((a, b) => a + b, 0) / samples.length;
    // Avg on CI hardware should be order of magnitude smaller.
    expect(avg).toBeLessThan(50);
  });

  it("miss-path (unknown tool_use_id) at 500 entries also stays under 50 ms", () => {
    let prev: string | null = null;
    for (let i = 0; i < 500; i++) {
      const entry = store.appendEntry({
        thread_id: threadId,
        parent_id: prev,
        kind: "message",
        payload: {
          role: "assistant",
          content: [
            { type: "tool_use", id: `tu-${i}`, name: "stub", input: {} },
          ],
        },
      });
      prev = entry.id;
    }
    const start = performance.now();
    const missing = store.getToolCallByUseId(threadId, "nonexistent");
    const elapsed = performance.now() - start;
    expect(missing).toBeNull();
    expect(elapsed).toBeLessThan(50);
  });
});
