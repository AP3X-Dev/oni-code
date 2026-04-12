import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { BashController } from "../../src/tools/bash.js";

function bashAvailable(): boolean {
  try {
    const r = spawnSync("bash", ["-c", "echo ok"], { encoding: "utf8" });
    return r.status === 0 && /ok/.test(r.stdout);
  } catch {
    return false;
  }
}

const HAS_BASH = bashAvailable();

describe("BashController persistent mode", () => {
  if (!HAS_BASH) {
    it.skip("bash not on PATH — skipping persistent-shell tests", () => {});
    return;
  }

  let root: string;
  let bc: BashController;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "oni-persist-"));
    bc = new BashController({ cwd: root, shellPath: "bash", persistent: true });
  });

  afterEach(async () => {
    bc.close();
    // Windows needs a moment for the shell's handles on the tmp cwd to release.
    await new Promise((r) => setTimeout(r, 200));
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  it("`cd` persists across exec() calls", async () => {
    // mkdir a subdir; cd into it; then a separate exec should still be inside it.
    const sub = join(root, "sub").replace(/\\/g, "/");
    const mk = await bc.exec({ command: `mkdir -p "${sub}"` });
    expect(mk.success).toBe(true);

    const enter = await bc.exec({ command: `cd "${sub}" && pwd` });
    expect(enter.success).toBe(true);
    const enterOut = JSON.parse(enter.output).stdout.trim();
    expect(enterOut.toLowerCase()).toContain("sub");

    const again = await bc.exec({ command: "pwd" });
    expect(again.success).toBe(true);
    const againOut = JSON.parse(again.output).stdout.trim();
    expect(againOut).toBe(enterOut);
  });

  it("`export` vars persist across exec() calls", async () => {
    const set = await bc.exec({ command: "export ONI_PERSIST_VAR=pineapple" });
    expect(set.success).toBe(true);

    const read = await bc.exec({ command: "echo $ONI_PERSIST_VAR" });
    expect(read.success).toBe(true);
    expect(JSON.parse(read.output).stdout.trim()).toBe("pineapple");
  });

  it("aliases persist when shell_command_prefix enables expand_aliases", async () => {
    const bc2 = new BashController({
      cwd: root,
      shellPath: "bash",
      persistent: true,
      shellCommandPrefix: "shopt -s expand_aliases",
    });
    try {
      await bc2.exec({ command: "alias greet='echo hi-from-alias'" });
      const r = await bc2.exec({ command: "greet" });
      expect(r.success).toBe(true);
      expect(JSON.parse(r.output).stdout).toContain("hi-from-alias");
    } finally {
      bc2.close();
    }
  });

  it("non-zero exit status (via `false`) is surfaced without killing the shell", async () => {
    // NOTE: `exit N` inside a persistent bash WILL kill the shell (same as any
    // REPL). Users call `(exit N)` or `false` to signal non-zero without dying.
    const bad = await bc.exec({ command: "false" });
    expect(bad.success).toBe(false);
    expect(JSON.parse(bad.output).exit_code).toBe(1);

    // Shell still alive — next command runs.
    const ok = await bc.exec({ command: "echo still-here" });
    expect(ok.success).toBe(true);
    expect(JSON.parse(ok.output).stdout).toContain("still-here");
  });

  it("explicit `exit N` kills the shell; next exec auto-spawns a fresh one", async () => {
    // Fire-and-forget — the marker never arrives, so we wait briefly then abort.
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 300);
    const dying = await bc.exec({ command: "exit 3", signal: ac.signal });
    expect(JSON.parse(dying.output).cancelled).toBe(true);

    const after = await bc.exec({ command: "echo fresh" });
    expect(after.success).toBe(true);
    expect(JSON.parse(after.output).stdout).toContain("fresh");
  });

  it("timeout tears down the shell; next exec recovers on a fresh shell", async () => {
    const slow = await bc.exec({ command: "sleep 5", timeout_ms: 200 });
    expect(slow.success).toBe(false);
    expect(JSON.parse(slow.output).cancelled).toBe(true);

    // Previous shell was killed; next exec spawns a fresh one and `cd` from
    // before is gone (expected: persistence is per-shell-life).
    const after = await bc.exec({ command: "echo back-alive" });
    expect(after.success).toBe(true);
    expect(JSON.parse(after.output).stdout).toContain("back-alive");
  });

  it("serializes concurrent exec() calls (no interleaved output)", async () => {
    const [a, b] = await Promise.all([
      bc.exec({ command: "echo first" }),
      bc.exec({ command: "echo second" }),
    ]);
    expect(a.success).toBe(true);
    expect(b.success).toBe(true);
    expect(JSON.parse(a.output).stdout.trim()).toBe("first");
    expect(JSON.parse(b.output).stdout.trim()).toBe("second");
  });

  it("close() is idempotent", () => {
    bc.close();
    bc.close();
    expect(true).toBe(true);
  });
});
