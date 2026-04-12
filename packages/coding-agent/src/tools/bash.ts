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
};

export type BashControllerOptions = {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  shellPath?: string;
  shellCommandPrefix?: string;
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
 * BashController holds cwd/env state across exec() calls. Aliases and shell
 * vars do NOT carry across calls in this v1 implementation — that requires a
 * long-lived interactive shell with frame markers on stdin/stdout, which is
 * scheduled for G10a. See advisor-log Decision 13.
 */
export class BashController {
  cwd: string;
  env: NodeJS.ProcessEnv;
  shellPath?: string;
  shellCommandPrefix?: string;

  constructor(opts: BashControllerOptions = {}) {
    this.cwd = opts.cwd ?? process.cwd();
    this.env = opts.env ?? getProcessEnvSnapshot();
    if (opts.shellPath !== undefined) this.shellPath = opts.shellPath;
    if (opts.shellCommandPrefix !== undefined) this.shellCommandPrefix = opts.shellCommandPrefix;
  }

  async exec(args: BashArgs): Promise<CoreToolResult> {
    const { command, timeout_ms = DEFAULT_TIMEOUT_MS, onUpdate, signal } = args;
    if (typeof command !== "string" || command.length === 0) return err('"command" is required', "EBADARG");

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
          cwd: this.cwd,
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
              `# cwd: ${this.cwd}\n# command: ${command}\n--- stdout ---\n${stdoutBuf}\n--- stderr ---\n${stderrBuf}\n`,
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
