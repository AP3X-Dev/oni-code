import { describe, expect, it, beforeEach, afterEach } from "vitest";
import { spawn, type ChildProcess } from "node:child_process";
import { tmpdir } from "node:os";
import {
  createBackgroundBashRegistry,
  type BackgroundBashRegistry,
} from "../../src/tools/background-bash-registry.js";
import {
  makeMonitorTool,
  makeBackgroundBashListTool,
  makeBackgroundBashKillTool,
} from "../../src/tools/background-tasks.js";

/**
 * S17 — unit tests for Monitor + BackgroundBashList + BackgroundBashKill.
 * Uses a real BackgroundBashRegistry wired to real child processes; the
 * tool-facing deps accept a stub runtime that exposes `{ bashRegistry, agentId }`.
 */

const NODE = process.execPath;
const IS_WINDOWS = process.platform === "win32";

function spawnNode(script: string): ChildProcess {
  return spawn(NODE, ["-e", script], {
    stdio: ["ignore", "pipe", "pipe"],
    detached: !IS_WINDOWS,
    windowsHide: true,
  });
}

function waitForExit(child: ChildProcess): Promise<void> {
  return new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode) return resolve();
    child.once("exit", () => resolve());
  });
}

let reg: BackgroundBashRegistry;
// Stub runtime: only `bashRegistry` + `agentId` are needed.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let stubRuntime: any;

beforeEach(() => {
  reg = createBackgroundBashRegistry({
    maxOutputBytes: 1024,
    tempDir: tmpdir(),
    finishedRetentionSec: 60,
    preserveTempOnKill: false,
    killGraceMs: 300,
    emit: () => {},
  });
  stubRuntime = { bashRegistry: reg, agentId: "agent-root" };
});

afterEach(async () => {
  await reg.shutdown();
});

describe("Monitor tool", () => {
  it("returns cursor-advanced output + finished state after task completes", async () => {
    const child = spawnNode(
      "process.stdout.write('chunk-A'); setTimeout(()=>{process.stdout.write('chunk-B'); process.exit(0);}, 20)",
    );
    reg.register({
      task_id: "mon-1",
      agent_id: "agent-root",
      cmd: "node -e ...",
      cwd: process.cwd(),
      child,
    });
    await waitForExit(child);
    await new Promise((r) => setTimeout(r, 60));

    const tool = makeMonitorTool({ runtime: () => stubRuntime });
    const r1 = await tool({ task_id: "mon-1" });
    expect(r1.success).toBe(true);
    const p1 = JSON.parse(r1.output as string);
    expect(p1.state).toBe("finished");
    expect(p1.finished).toBe(true);
    expect(p1.exit_code).toBe(0);
    expect(p1.output).toContain("chunk-A");
    expect(p1.output).toContain("chunk-B");
    expect(p1.next_cursor).toBeGreaterThan(0);

    // Follow-up at the prior cursor returns empty + monotonic next_cursor.
    const r2 = await tool({ task_id: "mon-1", cursor: p1.next_cursor });
    expect(r2.success).toBe(true);
    const p2 = JSON.parse(r2.output as string);
    expect(p2.output).toBe("");
    expect(p2.next_cursor).toBe(p1.next_cursor);
  }, 10_000);

  it("unknown task_id → recoverable ETASK_NOT_FOUND", async () => {
    const tool = makeMonitorTool({ runtime: () => stubRuntime });
    const r = await tool({ task_id: "does-not-exist" });
    expect(r.success).toBe(false);
    expect(r.class).toBe("recoverable");
    expect(r.error).toContain("ETASK_NOT_FOUND");
  });

  it("missing task_id → recoverable EINVALID_ARG", async () => {
    const tool = makeMonitorTool({ runtime: () => stubRuntime });
    const r = await tool({});
    expect(r.success).toBe(false);
    expect(r.error).toContain("task_id required");
  });

  it("follow:true blocks up to timeout_ms when task hasn't produced new bytes", async () => {
    // Long-lived task that prints nothing for > 200 ms.
    const child = spawnNode("setTimeout(()=>process.exit(0), 400)");
    reg.register({
      task_id: "mon-follow",
      agent_id: "agent-root",
      cmd: "sleeper",
      cwd: process.cwd(),
      child,
    });

    const tool = makeMonitorTool({ runtime: () => stubRuntime });
    const started = Date.now();
    const r = await tool({ task_id: "mon-follow", follow: true, timeout_ms: 150 });
    const elapsed = Date.now() - started;
    expect(r.success).toBe(true);
    // Waited close to timeout but bounded by ~timeout_ms+overhead.
    expect(elapsed).toBeGreaterThanOrEqual(100);
    expect(elapsed).toBeLessThan(450);
    await waitForExit(child);
  }, 10_000);
});

describe("BackgroundBashList tool", () => {
  it("scope:mine filters to caller agent_id by default", async () => {
    const a = spawnNode("setTimeout(()=>process.exit(0), 30)");
    const b = spawnNode("setTimeout(()=>process.exit(0), 30)");
    reg.register({ task_id: "a", agent_id: "agent-root", cmd: "x", cwd: process.cwd(), child: a });
    reg.register({ task_id: "b", agent_id: "agent-other", cmd: "x", cwd: process.cwd(), child: b });

    const tool = makeBackgroundBashListTool({ runtime: () => stubRuntime });
    const r = await tool({}, { agent_id: "agent-root" });
    expect(r.success).toBe(true);
    const p = JSON.parse(r.output as string);
    expect(p.tasks.map((t: { task_id: string }) => t.task_id)).toEqual(["a"]);

    const rAll = await tool({ scope: "all" }, { agent_id: "agent-root" });
    const pAll = JSON.parse(rAll.output as string);
    expect(pAll.tasks.map((t: { task_id: string }) => t.task_id).sort()).toEqual(["a", "b"]);

    await waitForExit(a);
    await waitForExit(b);
  }, 10_000);
});

describe("BackgroundBashKill tool", () => {
  it("kills a running task and reports killed:true; subsequent Monitor shows state:killed", async () => {
    const child = spawnNode("setInterval(()=>{}, 1000)");
    reg.register({
      task_id: "k-1",
      agent_id: "agent-root",
      cmd: "looper",
      cwd: process.cwd(),
      child,
    });
    const killTool = makeBackgroundBashKillTool({ runtime: () => stubRuntime });
    const r = await killTool({ task_id: "k-1" });
    expect(r.success).toBe(true);
    const p = JSON.parse(r.output as string);
    expect(p.killed).toBe(true);
    // Monitor reports killed.
    const mon = makeMonitorTool({ runtime: () => stubRuntime });
    const m = await mon({ task_id: "k-1" });
    const mp = JSON.parse(m.output as string);
    expect(mp.state).toBe("killed");
    expect(mp.finished).toBe(true);
  }, 10_000);

  it("unknown task_id → ETASK_NOT_FOUND", async () => {
    const tool = makeBackgroundBashKillTool({ runtime: () => stubRuntime });
    const r = await tool({ task_id: "nope" });
    expect(r.success).toBe(false);
    expect(r.error).toContain("ETASK_NOT_FOUND");
  });

  it("already-finished task → ETASK_ALREADY_FINISHED", async () => {
    const child = spawnNode("process.exit(0)");
    reg.register({
      task_id: "done",
      agent_id: "agent-root",
      cmd: "quick",
      cwd: process.cwd(),
      child,
    });
    await waitForExit(child);
    await new Promise((r) => setTimeout(r, 60));
    const tool = makeBackgroundBashKillTool({ runtime: () => stubRuntime });
    const r = await tool({ task_id: "done" });
    expect(r.success).toBe(false);
    expect(r.error).toContain("ETASK_ALREADY_FINISHED");
  }, 10_000);
});
