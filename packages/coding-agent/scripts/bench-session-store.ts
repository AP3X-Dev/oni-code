#!/usr/bin/env -S npx tsx
/**
 * Opt #15 — SessionStore perf benchmark harness.
 *
 * Decides whether the deep-perf work scoped in #15 (async write queue,
 * materialized active-state view) is worth building. Threshold: if the
 * worst-case resume-scan cost on a realistic session tree exceeds 50 ms,
 * the slice is justified and a follow-up PRP should scope it. Below 50
 * ms, close #15 as premature optimization.
 *
 * Scenarios:
 *   1. Baseline — one fresh session, no children, resume scan hits empty.
 *   2. Deep tree — 10 threads, 50 entries each = 500 entries, 20 orphan
 *      subagent_spawns (simulating a long-running coordinator with many
 *      crashed workers).
 *   3. Wide append — 2000 sequential appends on a single thread
 *      (simulates a long turn with many tool-call events).
 *
 * Run: `npx tsx packages/coding-agent/scripts/bench-session-store.ts`
 *
 * Output: JSON summary + human-readable verdict. Exit code 0 regardless;
 * the verdict is informational, not a CI gate.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { SessionStore } from "../src/session-store.js";

const THRESHOLD_MS = 50;

interface Scenario {
  name: string;
  setup_ms: number;
  scan_ms: number;
  entries_count: number;
  threads_count: number;
}

function timeSync<T>(fn: () => T): { ms: number; result: T } {
  const t0 = performance.now();
  const result = fn();
  return { ms: performance.now() - t0, result };
}

function run(): Scenario[] {
  const scenarios: Scenario[] = [];

  // --- Scenario 1: baseline ---------------------------------------------
  {
    const dir = mkdtempSync(join(tmpdir(), "oni-bench-15-"));
    const dbPath = join(dir, "s.db");
    const store = new SessionStore(dbPath);
    const { ms: setup_ms } = timeSync(() => store.create({ cwd: dir, model: "m" }));
    store.close();
    const store2 = new SessionStore(dbPath);
    const sessions = store2.list();
    const { ms: scan_ms } = timeSync(() => {
      for (const s of sessions) store2.entries(s.id);
    });
    store2.close();
    rmSync(dir, { recursive: true, force: true });
    scenarios.push({
      name: "baseline (1 session, 0 entries)",
      setup_ms,
      scan_ms,
      entries_count: 0,
      threads_count: 1,
    });
  }

  // --- Scenario 2: deep tree with orphan spawns -------------------------
  {
    const dir = mkdtempSync(join(tmpdir(), "oni-bench-15-"));
    const dbPath = join(dir, "s.db");
    const store = new SessionStore(dbPath);
    const threads: string[] = [];
    const t0 = performance.now();
    const parent = store.create({ cwd: dir, model: "m" });
    threads.push(parent.id);
    for (let t = 0; t < 9; t++) {
      const child = store.create({ cwd: dir, model: "m" });
      threads.push(child.id);
    }
    let lastParentId: string | null = null;
    for (const tid of threads) {
      lastParentId = null;
      for (let i = 0; i < 50; i++) {
        const isOrphanSpawn = tid === parent.id && i < 20;
        const kind = isOrphanSpawn ? "subagent_spawn" : "tool_call";
        const payload: Record<string, unknown> = isOrphanSpawn
          ? {
              subagent_id: `orphan-${i}`,
              subagent_thread_id: `orphan-thread-${i}`,
              parent_agent_id: "root",
              execution_mode: "sync",
            }
          : { tool: "read_file", args: { path: `x${i}.ts` } };
        const entry = store.appendEntry({
          thread_id: tid,
          parent_id: lastParentId,
          kind,
          payload,
        });
        lastParentId = entry.id;
      }
    }
    const setup_ms = performance.now() - t0;
    store.close();

    // Simulate runtime boot: open fresh handle, list sessions, load per-thread entries.
    const store2 = new SessionStore(dbPath);
    const sessions = store2.list();
    const { ms: scan_ms } = timeSync(() => {
      let total = 0;
      for (const s of sessions) {
        const entries = store2.entries(s.id);
        total += entries.length;
      }
      return total;
    });
    store2.close();
    rmSync(dir, { recursive: true, force: true });

    scenarios.push({
      name: "deep tree (10 threads x 50 entries + 20 orphan spawns)",
      setup_ms,
      scan_ms,
      entries_count: 500,
      threads_count: 10,
    });
  }

  // --- Scenario 3: wide append ------------------------------------------
  {
    const dir = mkdtempSync(join(tmpdir(), "oni-bench-15-"));
    const dbPath = join(dir, "s.db");
    const store = new SessionStore(dbPath);
    const parent = store.create({ cwd: dir, model: "m" });
    let last: string | null = null;
    const t0 = performance.now();
    for (let i = 0; i < 2000; i++) {
      const e = store.appendEntry({
        thread_id: parent.id,
        parent_id: last,
        kind: "tool_call",
        payload: { tool: "read_file", i },
      });
      last = e.id;
    }
    const setup_ms = performance.now() - t0;
    store.close();

    const store2 = new SessionStore(dbPath);
    const { ms: scan_ms } = timeSync(() => store2.entries(parent.id));
    store2.close();
    rmSync(dir, { recursive: true, force: true });

    scenarios.push({
      name: "wide append (2000 entries, single thread)",
      setup_ms,
      scan_ms,
      entries_count: 2000,
      threads_count: 1,
    });
  }

  return scenarios;
}

function main(): void {
  // Warm-up to avoid cold-start JIT skew.
  run();
  const scenarios = run();
  const summary = {
    threshold_ms: THRESHOLD_MS,
    scenarios,
    verdict: scenarios.some((s) => s.scan_ms > THRESHOLD_MS)
      ? "over-threshold — #15 async journal + materialized active-state scope is justified"
      : "under-threshold — close #15 as premature optimization",
  };
  console.log(JSON.stringify(summary, null, 2));
}

main();
