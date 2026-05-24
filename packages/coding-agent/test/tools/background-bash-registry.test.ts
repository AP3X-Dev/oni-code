import { describe, expect, it, beforeEach, afterEach } from "vitest";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn, type ChildProcess } from "node:child_process";
import { createBackgroundBashRegistry } from "../../src/tools/background-bash-registry.js";

/**
 * S04 — Unit tests for the background-task registry. Uses real child processes
 * via `node -e` (cross-platform) to verify lifecycle, kill escalation,
 * rolling-buffer spillover, agent-scoped cleanup, and retention expiry.
 */

const NODE = process.execPath;
const IS_WINDOWS = process.platform === "win32";

function spawnNode(script: string): ChildProcess {
  // `detached: !IS_WINDOWS` mirrors BashController's process-group behaviour
  // so the registry's tree-kill path exercises the real code path.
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

let reg: ReturnType<typeof createBackgroundBashRegistry>;

beforeEach(() => {
  reg = createBackgroundBashRegistry({
    maxOutputBytes: 64,
    tempDir: tmpdir(),
    finishedRetentionSec: 60,
    preserveTempOnKill: false,
    killGraceMs: 300,
    emit: () => {},
  });
});

afterEach(async () => {
  await reg.shutdown();
});

describe("createBackgroundBashRegistry", () => {
  it("register → get → list (running + finished filters)", async () => {
    const child = spawnNode("setTimeout(()=>process.exit(0), 50)");
    const task = reg.register({
      task_id: "t-1",
      agent_id: "a-1",
      cmd: "node -e ...",
      cwd: process.cwd(),
      child,
    });
    expect(task.state).toBe("running");
    expect(reg.get("t-1")?.task_id).toBe("t-1");
    expect(reg.list({ agent_id: "a-1", state: "running" }).length).toBe(1);

    await waitForExit(child);
    // allow one microtask for exit listeners
    await new Promise((r) => setTimeout(r, 20));
    expect(reg.get("t-1")?.state).toBe("finished");
    expect(reg.list({ state: "running" }).length).toBe(0);
    expect(reg.list({ state: "finished" }).length).toBe(1);
  });

  it("kill SIGTERM; escalates to SIGKILL after grace period", async () => {
    // Node child that traps SIGTERM on POSIX and ignores it briefly. On
    // Windows there are no signals, so taskkill path applies regardless.
    const script = IS_WINDOWS
      ? "setInterval(()=>{},1000)"
      : "process.on('SIGTERM',()=>{}); setInterval(()=>{},1000)";
    const child = spawnNode(script);
    reg.register({
      task_id: "t-kill",
      agent_id: "a-1",
      cmd: "loop",
      cwd: process.cwd(),
      child,
    });
    const killRes = await reg.kill("t-kill");
    expect(killRes.killed).toBe(true);
    await waitForExit(child);
    // 300ms grace + escalation; allow generous margin.
    expect(child.exitCode !== null || child.signalCode !== null).toBe(true);
  }, 10_000);

  it("kill returns already_finished when task has exited", async () => {
    const child = spawnNode("process.exit(0)");
    reg.register({
      task_id: "t-done",
      agent_id: "a-1",
      cmd: "exit",
      cwd: process.cwd(),
      child,
    });
    await waitForExit(child);
    await new Promise((r) => setTimeout(r, 30));
    const res = await reg.kill("t-done");
    expect(res.killed).toBe(false);
    expect(res.reason).toBe("already_finished");
  });

  it("killByAgent scope: kills only caller's tasks", async () => {
    const scriptLoop = IS_WINDOWS
      ? "setInterval(()=>{},1000)"
      : "process.on('SIGTERM',()=>process.exit(0)); setInterval(()=>{},1000)";
    const cA = spawnNode(scriptLoop);
    const cB = spawnNode(scriptLoop);
    reg.register({ task_id: "tA", agent_id: "A", cmd: "x", cwd: process.cwd(), child: cA });
    reg.register({ task_id: "tB", agent_id: "B", cmd: "x", cwd: process.cwd(), child: cB });
    const killed = await reg.killByAgent("A");
    expect(killed).toContain("tA");
    expect(killed).not.toContain("tB");
    await waitForExit(cA);
    // B should still be running.
    expect(cB.exitCode).toBeNull();
    // Clean up B.
    await reg.kill("tB");
    await waitForExit(cB);
  }, 10_000);

  it("rolling buffer spillover: overflow writes to temp file, rolling_output capped", async () => {
    // Emit ~400 bytes to stdout; cap is 64.
    const script = "process.stdout.write('a'.repeat(400)); process.exit(0)";
    const child = spawnNode(script);
    const task = reg.register({
      task_id: "t-spill",
      agent_id: "A",
      cmd: "spill",
      cwd: process.cwd(),
      child,
    });
    await waitForExit(child);
    await new Promise((r) => setTimeout(r, 60));
    expect(task.rolling_output.length).toBeLessThanOrEqual(64);
    expect(task.truncated).toBe(true);
    // temp file should exist and contain the full 400 bytes of output.
    const content = await fs.readFile(task.temp_file_path, "utf8");
    expect(content.length).toBeGreaterThanOrEqual(400);
  });

  it("creates the temp file before register returns", async () => {
    const child = spawnNode("setTimeout(()=>process.exit(0), 50)");
    const task = reg.register({
      task_id: "t-temp-ready",
      agent_id: "A",
      cmd: "idle",
      cwd: process.cwd(),
      child,
    });
    const stat = await fs.stat(task.temp_file_path);
    expect(stat.isFile()).toBe(true);
    await reg.kill("t-temp-ready");
    await waitForExit(child);
  }, 10_000);

  it("retention expiry: finished task removed and temp file unlinked", async () => {
    // Use a short retention (0s) on a dedicated registry so we don't fight
    // fake timers against real child-process exit events.
    const shortReg = createBackgroundBashRegistry({
      maxOutputBytes: 64,
      tempDir: tmpdir(),
      finishedRetentionSec: 0, // evict as soon as the task finishes
      preserveTempOnKill: false,
      killGraceMs: 300,
      emit: () => {},
    });
    try {
      const child = spawnNode("process.exit(0)");
      const task = shortReg.register({
        task_id: "t-ret",
        agent_id: "A",
        cmd: "exit",
        cwd: process.cwd(),
        child,
      });
      const path = task.temp_file_path;
      await waitForExit(child);
      // Wait a couple of ticks for exit listener + 0ms retention timer.
      await new Promise((r) => setTimeout(r, 60));
      expect(shortReg.get("t-ret")).toBeUndefined();
      let exists = true;
      try {
        await fs.stat(path);
      } catch {
        exists = false;
      }
      expect(exists).toBe(false);
    } finally {
      await shortReg.shutdown();
    }
  });

  it("shutdown: kills running tasks and unlinks their temp files", async () => {
    const scriptLoop = IS_WINDOWS
      ? "setInterval(()=>{},1000)"
      : "process.on('SIGTERM',()=>process.exit(0)); setInterval(()=>{},1000)";
    const child = spawnNode(scriptLoop);
    const t = reg.register({
      task_id: "t-sd",
      agent_id: "A",
      cmd: "loop",
      cwd: process.cwd(),
      child,
    });
    const temp = t.temp_file_path;
    await reg.shutdown();
    await waitForExit(child);
    // File cleaned (best-effort).
    let exists = true;
    try {
      await fs.stat(temp);
    } catch {
      exists = false;
    }
    expect(exists).toBe(false);
    // Subsequent shutdown is safe.
    await reg.shutdown();
  }, 10_000);

  it("size() reflects registry map size", async () => {
    expect(reg.size()).toBe(0);
    const child = spawnNode("process.exit(0)");
    reg.register({ task_id: "n", agent_id: "A", cmd: "x", cwd: process.cwd(), child });
    expect(reg.size()).toBe(1);
    await waitForExit(child);
  });
});

describe("createBackgroundBashRegistry — readTail (S17)", () => {
  it("returns the rolling output from cursor=0, advances next_cursor, exposes task_state", async () => {
    const child = spawnNode(
      "process.stdout.write('hello-world'); setTimeout(()=>process.exit(0), 30)",
    );
    const task = reg.register({
      task_id: "tail-1",
      agent_id: "A",
      cmd: "x",
      cwd: process.cwd(),
      child,
    });
    await waitForExit(child);
    // Allow the registry's exit handler to finalize.
    await new Promise((r) => setTimeout(r, 50));
    const r1 = await reg.readTail(task.task_id, 0);
    expect(r1).toBeTruthy();
    expect(r1!.task_state).toBe("finished");
    expect(r1!.output).toContain("hello-world");
    expect(r1!.next_cursor).toBeGreaterThan(0);
    expect(r1!.next_cursor).toBeGreaterThanOrEqual(r1!.output.length);
    // Follow-up read at the new cursor is empty.
    const r2 = await reg.readTail(task.task_id, r1!.next_cursor);
    expect(r2).toBeTruthy();
    expect(r2!.output).toBe("");
    expect(r2!.next_cursor).toBe(r1!.next_cursor);
    expect(r2!.eof_reached).toBe(true);
  }, 10_000);

  it("unknown task_id returns undefined", async () => {
    const res = await reg.readTail("does-not-exist", 0);
    expect(res).toBeUndefined();
  });

  it("caps a single read at the max slice bytes (64 KiB)", async () => {
    // Produce > 64 KiB via a tight write loop inside the child (keeps the
    // command line short on Windows while exercising the slice cap).
    const child = spawnNode(
      "let s='x'.repeat(1024); for (let i=0;i<70;i++) process.stdout.write(s); setTimeout(()=>process.exit(0), 30)",
    );
    const task = reg.register({
      task_id: "tail-big",
      agent_id: "A",
      cmd: "x",
      cwd: process.cwd(),
      child,
    });
    await waitForExit(child);
    await new Promise((r) => setTimeout(r, 100));
    const r1 = await reg.readTail(task.task_id, 0);
    expect(r1).toBeTruthy();
    // Single-call slice cap is 64 KiB.
    expect(r1!.output.length).toBeLessThanOrEqual(64 * 1024);
    expect(r1!.next_cursor).toBeLessThanOrEqual(64 * 1024);
    // Continue past the cap to drain.
    const r2 = await reg.readTail(task.task_id, r1!.next_cursor);
    expect(r2!.output.length).toBeGreaterThan(0);
  }, 15_000);
});

describe("createBackgroundBashRegistry — temp file path", () => {
  it("places temp files in configured tempDir with task_id in filename", async () => {
    const t = join(tmpdir(), "oni-test-" + Math.random().toString(36).slice(2));
    await fs.mkdir(t, { recursive: true });
    const custom = createBackgroundBashRegistry({
      maxOutputBytes: 64,
      tempDir: t,
      finishedRetentionSec: 60,
      preserveTempOnKill: false,
      killGraceMs: 300,
      emit: () => {},
    });
    try {
      const child = spawnNode("process.exit(0)");
      const task = custom.register({
        task_id: "abc-123",
        agent_id: "A",
        cmd: "x",
        cwd: process.cwd(),
        child,
      });
      expect(task.temp_file_path).toContain("abc-123");
      expect(task.temp_file_path.startsWith(t)).toBe(true);
      await waitForExit(child);
    } finally {
      await custom.shutdown();
      await fs.rm(t, { recursive: true, force: true });
    }
  });
});
