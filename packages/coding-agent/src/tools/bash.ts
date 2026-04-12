import { spawn, type ChildProcess } from "node:child_process";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import type { CoreToolResult } from "./read.js";
import { getProcessEnvSnapshot, getWindowsComspec } from "../config.js";

export type BashArgs = {
  command: string;
  timeout_ms?: number;
  onUpdate?: (chunk: string) => void;
  signal?: AbortSignal;
  /**
   * S04 — per-call cwd override. When present, wins over
   * `BashController.cwd`. When absent, falls through to the controller's
   * constructor-level default. Unwinds S02's swap-and-restore anti-pattern
   * in the auto-rollback test_command path (see
   * `clean-room/parity/s02-summary.md` §Risks).
   */
  cwd?: string;
};

export type BashControllerOptions = {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  shellPath?: string;
  shellCommandPrefix?: string;
  /**
   * When true, keep a single long-lived shell across exec() calls so that
   * `cd`, `export`, and aliases persist. Off by default (per-call spawn).
   * Requires a bash-compatible shell (git-bash works on Windows).
   */
  persistent?: boolean;
};

const DEFAULT_TIMEOUT_MS = 10_000;
const BUFFER_CAP = 100_000;
const IS_WINDOWS = process.platform === "win32";

function err(error: string, error_code?: string): CoreToolResult {
  const payload = error_code ? `${error} [${error_code}]` : error;
  return { tool_name: "bash", success: false, output: "", error: payload };
}

/**
 * Strip ANSI escape sequences (CSI + OSC + common controls) and replace other
 * C0 control chars with a printable stand-in so downstream markdown renderers
 * don't go haywire. Keeps tab and newline intact.
 */
export function sanitizeShellOutput(raw: string): string {
  const ansiStripped = raw
    // CSI: ESC [ ... <final byte>
    .replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, "")
    // OSC: ESC ] ... BEL or ESC \
    .replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g, "")
    // Simple ESC-letter sequences
    .replace(/\u001b[()][A-Z0-9]/g, "")
    .replace(/\u001b[=>]/g, "");

  const crlfNormalized = ansiStripped.replace(/\r\n/g, "\n");
  // Strip stray lone CRs (progress bars).
  const crStripped = crlfNormalized.replace(/\r/g, "");

  // Replace remaining C0 control bytes (except \n and \t) with ·.
  return crStripped.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "·");
}

function chooseShell(explicit?: string): { shell: string; flag: string } {
  if (explicit) return { shell: explicit, flag: IS_WINDOWS ? "/c" : "-c" };
  if (IS_WINDOWS) return { shell: getWindowsComspec(), flag: "/c" };
  return { shell: "/bin/bash", flag: "-c" };
}

/**
 * S04 — Spawn a shell command detached without awaiting. Used by the `bash`
 * tool's `run_in_background: true` path so the task handler registers the
 * child with the BackgroundBashRegistry. Respects the same shell / prefix /
 * detached / windowsHide logic as the foreground path.
 */
export function spawnDetachedBash(opts: {
  command: string;
  cwd: string;
  env?: NodeJS.ProcessEnv;
  shellPath?: string;
  shellCommandPrefix?: string;
}): ChildProcess {
  const { shell, flag } = chooseShell(opts.shellPath);
  const joiner = IS_WINDOWS ? " & " : "\n";
  const fullCommand = opts.shellCommandPrefix
    ? `${opts.shellCommandPrefix}${joiner}${opts.command}`
    : opts.command;
  return spawn(shell, [flag, fullCommand], {
    cwd: opts.cwd,
    env: opts.env ?? getProcessEnvSnapshot(),
    detached: !IS_WINDOWS,
    windowsHide: true,
  });
}

/**
 * Kill a child and, best-effort, its descendants. On POSIX the child was
 * spawned in its own process group (detached: true) so killing `-pid` signals
 * the group. On Windows, use `taskkill /F /T /PID`.
 */
function treeKill(child: ChildProcess): void {
  if (!child.pid || child.exitCode !== null || child.signalCode) return;
  if (IS_WINDOWS) {
    try {
      spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore" });
    } catch {
      try { child.kill("SIGTERM"); } catch { /* nothing else we can do */ }
    }
  } else {
    try {
      process.kill(-child.pid, "SIGTERM");
    } catch {
      try { child.kill("SIGTERM"); } catch { /* */ }
    }
  }
}

/**
 * BashController holds cwd/env state across exec() calls.
 *
 * Two modes:
 *   - Per-call (default): each exec spawns a fresh shell. cwd/env overrides
 *     carry via the spawned env, but `cd`/`export`/aliases do NOT persist.
 *   - Persistent (`persistent: true`): keeps a long-lived bash with
 *     marker-framed stdin/stdout so `cd`, `export`, and aliases DO persist
 *     across exec() calls. Requires a bash-compatible shell (git-bash works
 *     on Windows). Calls serialize via an internal async queue.
 */
export class BashController {
  cwd: string;
  env: NodeJS.ProcessEnv;
  shellPath?: string;
  shellCommandPrefix?: string;
  readonly persistent: boolean;

  private persistentShell: ChildProcess | null = null;
  private persistentQueue: Promise<unknown> = Promise.resolve();
  /**
   * Fresh AbortController per in-flight `exec()`. Composed with the caller's
   * `args.signal` via AbortSignal.any() — either source triggers child kill.
   * `abortCurrent()` fires this controller for external cancellation (e.g.
   * the RPC `abort_bash` hook — Item #4a).
   */
  private _currentAborter: AbortController | null = null;

  constructor(opts: BashControllerOptions = {}) {
    this.cwd = opts.cwd ?? process.cwd();
    this.env = opts.env ?? getProcessEnvSnapshot();
    this.persistent = Boolean(opts.persistent);
    if (opts.shellPath !== undefined) this.shellPath = opts.shellPath;
    if (opts.shellCommandPrefix !== undefined) this.shellCommandPrefix = opts.shellCommandPrefix;
  }

  /**
   * Cancel the currently in-flight `exec()` call, if any. No-op otherwise.
   * Wired by the RPC `abort_bash` command so users can kill a long-running
   * shell command without aborting the entire turn (Item #4a).
   */
  abortCurrent(): void {
    this._currentAborter?.abort();
  }

  /** Terminate the long-lived shell (if any). Safe to call multiple times. */
  close(): void {
    if (this.persistentShell && !this.persistentShell.killed) {
      try {
        treeKill(this.persistentShell);
      } catch {
        /* ignore */
      }
    }
    this.persistentShell = null;
  }

  async exec(args: BashArgs): Promise<CoreToolResult> {
    // Chain an internal AbortController with the caller's signal so
    // `abortCurrent()` can cancel even when no external signal was passed.
    const internal = new AbortController();
    this._currentAborter = internal;
    const composed =
      args.signal !== undefined
        ? AbortSignal.any([args.signal, internal.signal])
        : internal.signal;
    const withSignal: BashArgs = { ...args, signal: composed };
    try {
      if (this.persistent) return await this.execPersistent(withSignal);
      return await this.execFresh(withSignal);
    } finally {
      if (this._currentAborter === internal) this._currentAborter = null;
    }
  }

  /** Original per-call spawn path (unchanged behavior from G10). */
  private async execFresh(args: BashArgs): Promise<CoreToolResult> {
    const { command, timeout_ms = DEFAULT_TIMEOUT_MS, onUpdate, signal } = args;
    if (typeof command !== "string" || command.length === 0) return err('"command" is required', "EBADARG");
    // S04 — per-call cwd override wins over constructor-level default. Unwinds
    // the S02 swap-and-restore anti-pattern.
    const effectiveCwd = typeof args.cwd === "string" && args.cwd.length > 0 ? args.cwd : this.cwd;

    const { shell, flag } = chooseShell(this.shellPath);
    // Join prefix + command with a shell-appropriate separator: `\n` for
    // bash-style shells, ` & ` for cmd.exe (which doesn't split on newlines).
    const joiner = IS_WINDOWS ? " & " : "\n";
    const fullCommand = this.shellCommandPrefix
      ? `${this.shellCommandPrefix}${joiner}${command}`
      : command;

    return new Promise<CoreToolResult>((resolve) => {
      let child: ChildProcess;
      try {
        child = spawn(shell, [flag, fullCommand], {
          cwd: effectiveCwd,
          env: this.env,
          detached: !IS_WINDOWS,
          // windowsHide keeps a popup from appearing on Windows GUI contexts.
          windowsHide: true,
        });
      } catch (e) {
        const n = e as NodeJS.ErrnoException;
        resolve(err(`${n.code ?? "ESPAWN"}: ${n.message}`, n.code));
        return;
      }

      let stdoutBuf = "";
      let stderrBuf = "";
      let totalBytes = 0;
      let truncated = false;
      let cancelled = false;
      let timedOut = false;

      const appendOutput = (stream: "stdout" | "stderr", chunk: string) => {
        const sanitized = sanitizeShellOutput(chunk);
        totalBytes += sanitized.length;
        if (stream === "stdout") stdoutBuf += sanitized;
        else stderrBuf += sanitized;
        if (totalBytes > BUFFER_CAP) {
          truncated = true;
          // Keep the tail by trimming from the front when either buffer grows past 80% of cap.
          if (stdoutBuf.length > BUFFER_CAP * 0.8) stdoutBuf = stdoutBuf.slice(-Math.floor(BUFFER_CAP * 0.8));
          if (stderrBuf.length > BUFFER_CAP * 0.8) stderrBuf = stderrBuf.slice(-Math.floor(BUFFER_CAP * 0.8));
        }
        onUpdate?.(sanitized);
      };

      child.stdout?.on("data", (b: Buffer) => appendOutput("stdout", b.toString("utf8")));
      child.stderr?.on("data", (b: Buffer) => appendOutput("stderr", b.toString("utf8")));

      const timer = setTimeout(() => {
        timedOut = true;
        treeKill(child);
      }, timeout_ms);

      const onAbort = () => {
        cancelled = true;
        treeKill(child);
      };
      if (signal) {
        if (signal.aborted) onAbort();
        else signal.addEventListener("abort", onAbort, { once: true });
      }

      child.on("error", (e) => {
        clearTimeout(timer);
        const n = e as NodeJS.ErrnoException;
        resolve(err(`spawn failed: ${n.message}`, n.code));
      });

      child.on("close", async (code) => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);

        let full_output_path: string | undefined;
        if (truncated) {
          try {
            const hex = randomBytes(4).toString("hex");
            full_output_path = join(tmpdir(), `oni-bash-${hex}.log`);
            await fs.writeFile(
              full_output_path,
              `# cwd: ${effectiveCwd}\n# command: ${command}\n--- stdout ---\n${stdoutBuf}\n--- stderr ---\n${stderrBuf}\n`,
              "utf8",
            );
          } catch {
            full_output_path = undefined;
          }
        }

        const result = {
          stdout: stdoutBuf,
          stderr: stderrBuf,
          exit_code: code,
          cancelled: cancelled || timedOut,
          truncated,
          ...(full_output_path ? { full_output_path } : {}),
          ...(timedOut ? { timed_out: true as const } : {}),
        };

        resolve({
          tool_name: "bash",
          success: !cancelled && !timedOut && code === 0,
          output: JSON.stringify(result),
          ...(cancelled || timedOut || code !== 0
            ? { error: timedOut ? `timed out after ${timeout_ms}ms` : cancelled ? "cancelled" : `exit ${code}` }
            : {}),
        });
      });
    });
  }

  // ---------------------------------------------------------------- persistent --

  private ensurePersistentShell(): ChildProcess {
    if (this.persistentShell && !this.persistentShell.killed && this.persistentShell.exitCode === null) {
      return this.persistentShell;
    }
    const shellPath = this.shellPath ?? (IS_WINDOWS ? "bash" : "/bin/bash");
    const child = spawn(shellPath, ["--noprofile", "--norc"], {
      cwd: this.cwd,
      env: this.env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    this.persistentShell = child;
    child.on("exit", () => {
      if (this.persistentShell === child) this.persistentShell = null;
    });
    // Run shellCommandPrefix once on shell start, if provided.
    if (this.shellCommandPrefix && child.stdin) {
      child.stdin.write(this.shellCommandPrefix + "\n");
    }
    return child;
  }

  private execPersistent(args: BashArgs): Promise<CoreToolResult> {
    const next = this.persistentQueue.then(() => this.runOnePersistent(args));
    this.persistentQueue = next.catch(() => undefined);
    return next;
  }

  private runOnePersistent(args: BashArgs): Promise<CoreToolResult> {
    const { command, timeout_ms = DEFAULT_TIMEOUT_MS, onUpdate, signal } = args;
    if (typeof command !== "string" || command.length === 0) {
      return Promise.resolve(err('"command" is required', "EBADARG"));
    }
    const child = this.ensurePersistentShell();
    const marker = "__ONI_" + randomBytes(6).toString("hex") + "__";
    const stdoutEnd = new RegExp(`\n${marker}:(-?\\d+)\n`);
    const stderrEnd = new RegExp(`\n${marker}\n`);

    return new Promise<CoreToolResult>((resolve) => {
      let stdoutBuf = "";
      let stderrBuf = "";
      let exitCode: number | null = null;
      let stdoutDone = false;
      let stderrDone = false;
      let cancelled = false;
      let timedOut = false;
      let finalized = false;

      const finalize = () => {
        if (finalized) return;
        finalized = true;
        child.stdout?.off("data", onOut);
        child.stderr?.off("data", onErr);
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);

        if (cancelled || timedOut) {
          // The shell state is corrupt mid-command; kill so next exec respawns.
          this.close();
        }

        const result = {
          stdout: sanitizeShellOutput(stdoutBuf),
          stderr: sanitizeShellOutput(stderrBuf),
          exit_code: exitCode,
          cancelled: cancelled || timedOut,
          truncated: false,
          ...(timedOut ? { timed_out: true as const } : {}),
        };
        resolve({
          tool_name: "bash",
          success: !cancelled && !timedOut && exitCode === 0,
          output: JSON.stringify(result),
          ...(cancelled || timedOut || exitCode !== 0
            ? { error: timedOut ? `timed out after ${timeout_ms}ms` : cancelled ? "cancelled" : `exit ${exitCode}` }
            : {}),
        });
      };

      const checkDone = () => {
        if (stdoutDone && stderrDone) finalize();
      };

      const onOut = (b: Buffer) => {
        const chunk = b.toString("utf8");
        stdoutBuf += chunk;
        onUpdate?.(sanitizeShellOutput(chunk));
        const m = stdoutBuf.match(stdoutEnd);
        if (m) {
          exitCode = Number(m[1]);
          stdoutBuf = stdoutBuf.slice(0, m.index ?? 0);
          stdoutDone = true;
          checkDone();
        }
      };
      const onErr = (b: Buffer) => {
        const chunk = b.toString("utf8");
        stderrBuf += chunk;
        const m = stderrBuf.match(stderrEnd);
        if (m) {
          stderrBuf = stderrBuf.slice(0, m.index ?? 0);
          stderrDone = true;
          checkDone();
        }
      };

      child.stdout?.on("data", onOut);
      child.stderr?.on("data", onErr);

      const timer = setTimeout(() => {
        timedOut = true;
        finalize();
      }, timeout_ms);

      const onAbort = () => {
        cancelled = true;
        finalize();
      };
      if (signal) {
        if (signal.aborted) onAbort();
        else signal.addEventListener("abort", onAbort, { once: true });
      }

      // Frame: run the command then print an end marker with exit code on stdout and a plain end marker on stderr.
      // Each `printf` on its own line ensures atomicity even if the user's command writes trailing output without a newline.
      const frame =
        `{ ${command}; } ; __ONI_CODE=$?\n` +
        `printf '\\n%s:%s\\n' "${marker}" "$__ONI_CODE"\n` +
        `printf '\\n%s\\n' "${marker}" 1>&2\n`;
      try {
        child.stdin?.write(frame);
      } catch (e) {
        // Shell died between ensure and write — restart next call.
        this.close();
        resolve(err(`persistent shell write failed: ${(e as Error).message}`, "ESHELL_WRITE"));
      }
    });
  }
}

/**
 * Convenience wrapper: one-shot bash with a fresh BashController. The tool
 * registry will wrap a long-lived controller per session (G12).
 */
export async function bashOnce(args: BashArgs & BashControllerOptions): Promise<CoreToolResult> {
  const bc = new BashController({
    cwd: args.cwd ?? process.cwd(),
    env: args.env ?? getProcessEnvSnapshot(),
    ...(args.shellPath !== undefined ? { shellPath: args.shellPath } : {}),
    ...(args.shellCommandPrefix !== undefined ? { shellCommandPrefix: args.shellCommandPrefix } : {}),
  });
  return bc.exec(args);
}
