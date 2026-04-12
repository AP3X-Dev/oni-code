/**
 * S06 — Subprocess spawn primitive for the hooks engine.
 *
 * Direct `child_process.spawn` rather than adapting `BashController.exec`:
 *   - BashController's exec returns a `CoreToolResult` (JSON-wrapped stdout
 *     tuned for tool semantics); the hooks engine needs raw {exit_code,
 *     stdout, stderr, timed_out}.
 *   - BashController has no stdin path; hooks need JSON payload piped in.
 *   - Reuse of its process-tree kill pattern keeps parity with S04 but
 *     avoids importing the module-private helper (it's not exported).
 *
 * Output caps: 256KB per stream (NFR for bounded memory).
 * Timeout: process-tree kill via SIGTERM → SIGKILL on POSIX (detached +
 *   `process.kill(-pgid, sig)`), `taskkill /T /F` on Windows.
 */

import { spawn, type ChildProcess } from "node:child_process";
import type { RunShellCommandOpts, RunShellCommandResult } from "./types.js";
import { getProcessEnvSnapshot, getWindowsComspec } from "../config.js";

const IS_WINDOWS = process.platform === "win32";
const DEFAULT_OUTPUT_CAP = 256 * 1024;
const DEFAULT_KILL_GRACE_MS = 2000;

function chooseShell(): { shell: string; flag: string } {
  if (IS_WINDOWS) return { shell: getWindowsComspec(), flag: "/c" };
  return { shell: "/bin/sh", flag: "-c" };
}

/**
 * Signal a child and its descendants. Best-effort. Safe when already exited.
 */
function treeKillSoft(child: ChildProcess): void {
  if (!child.pid || child.exitCode !== null || child.signalCode) return;
  if (IS_WINDOWS) {
    try {
      spawn("taskkill", ["/pid", String(child.pid), "/T"], { stdio: "ignore" });
    } catch {
      try {
        child.kill("SIGTERM");
      } catch {
        /* ignore */
      }
    }
  } else {
    try {
      process.kill(-child.pid, "SIGTERM");
    } catch {
      try {
        child.kill("SIGTERM");
      } catch {
        /* ignore */
      }
    }
  }
}

function treeKillHard(child: ChildProcess): void {
  if (!child.pid || child.exitCode !== null) return;
  if (IS_WINDOWS) {
    try {
      spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore" });
    } catch {
      try {
        child.kill("SIGKILL");
      } catch {
        /* ignore */
      }
    }
  } else {
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {
      try {
        child.kill("SIGKILL");
      } catch {
        /* ignore */
      }
    }
  }
}

/**
 * Spawn a shell command, pipe stdin, collect stdout/stderr, enforce timeout.
 *
 * Notes:
 *   - stdout/stderr are hard-capped at 256KB each; excess is DROPPED (not
 *     spilled to disk — hooks are short-lived and bounded).
 *   - Timeout triggers SIGTERM; after `killGraceMs`, SIGKILL if still alive.
 *   - Return shape matches `RunShellCommandResult` directly.
 */
export async function runShellCommand(
  cmd: string,
  opts: RunShellCommandOpts,
): Promise<RunShellCommandResult> {
  const { shell, flag } = chooseShell();
  return new Promise<RunShellCommandResult>((resolve) => {
    let child: ChildProcess;
    try {
      child = spawn(shell, [flag, cmd], {
        cwd: opts.cwd,
        env: { ...getProcessEnvSnapshot(), ...opts.env },
        detached: !IS_WINDOWS,
        windowsHide: true,
        stdio: ["pipe", "pipe", "pipe"],
      });
    } catch (e) {
      const msg = (e as Error).message ?? String(e);
      resolve({
        exit_code: null,
        stdout: "",
        stderr: `spawn_failed: ${msg}`,
      });
      return;
    }

    let stdoutBuf = "";
    let stderrBuf = "";
    let timedOut = false;
    let cancelled = false;
    const cap = DEFAULT_OUTPUT_CAP;

    const appendCapped = (which: "out" | "err", chunk: string): void => {
      const buf = which === "out" ? stdoutBuf : stderrBuf;
      const remaining = cap - buf.length;
      if (remaining <= 0) return;
      const slice = chunk.length > remaining ? chunk.slice(0, remaining) : chunk;
      if (which === "out") stdoutBuf += slice;
      else stderrBuf += slice;
    };

    child.stdout?.on("data", (b: Buffer) => appendCapped("out", b.toString("utf8")));
    child.stderr?.on("data", (b: Buffer) => appendCapped("err", b.toString("utf8")));

    // Timeout — SIGTERM → SIGKILL escalation.
    const softKillTimer = setTimeout(() => {
      timedOut = true;
      treeKillSoft(child);
      hardKillTimer = setTimeout(() => {
        treeKillHard(child);
      }, DEFAULT_KILL_GRACE_MS);
    }, Math.max(1, opts.timeout_ms));
    let hardKillTimer: ReturnType<typeof setTimeout> | null = null;

    // External abort signal composes with the timeout.
    const onAbort = (): void => {
      if (!cancelled && !timedOut) {
        cancelled = true;
        treeKillSoft(child);
        hardKillTimer = setTimeout(() => {
          treeKillHard(child);
        }, DEFAULT_KILL_GRACE_MS);
      }
    };
    if (opts.signal) {
      if (opts.signal.aborted) onAbort();
      else opts.signal.addEventListener("abort", onAbort, { once: true });
    }

    // Pipe the stdin payload and close.
    try {
      child.stdin?.end(opts.stdin);
    } catch {
      /* stdin closed early — child will see EOF */
    }

    child.on("error", (e) => {
      clearTimeout(softKillTimer);
      if (hardKillTimer) clearTimeout(hardKillTimer);
      opts.signal?.removeEventListener("abort", onAbort);
      const msg = (e as Error).message ?? String(e);
      resolve({
        exit_code: null,
        stdout: stdoutBuf,
        stderr: stderrBuf + `\n[runShellCommand] ${msg}`,
        ...(timedOut ? { timed_out: true as const } : {}),
      });
    });

    child.on("close", (code, signal) => {
      clearTimeout(softKillTimer);
      if (hardKillTimer) clearTimeout(hardKillTimer);
      opts.signal?.removeEventListener("abort", onAbort);

      const out: RunShellCommandResult = {
        exit_code: timedOut || cancelled ? null : code,
        stdout: stdoutBuf,
        stderr: stderrBuf,
      };
      if (typeof signal === "string" && signal.length > 0) out.signal = signal;
      if (timedOut) out.timed_out = true;
      resolve(out);
    });
  });
}

// Cap exposed for tests/callers that want to override it (future slice).
export const HOOK_OUTPUT_CAP_BYTES = DEFAULT_OUTPUT_CAP;
