/**
 * S04 — Background bash task registry. Closure-factory pattern; one instance
 * per AgentRuntime. Owns the `Map<task_id, BackgroundTask>`, attaches
 * stdout/stderr/exit listeners on register, maintains a rolling in-memory
 * tail capped at `maxOutputBytes`, spills overflow to a per-task temp file,
 * emits `bash_task_started` / `bash_output_chunk` / `bash_task_finished`
 * events via the caller-supplied `emit` callback, and schedules
 * retention-expiry eviction after a task finishes.
 *
 * Key invariants:
 *   - `task_id` is a UUID; no collisions possible between agents.
 *   - `agent_id` scopes cleanup: `killByAgent` only touches its caller's tasks.
 *   - `shutdown()` is idempotent — calling twice is a no-op after the first.
 *   - Temp files always exist for background tasks (live tail from disk).
 *   - Kill escalation: SIGTERM → `killGraceMs` → SIGKILL (or
 *     `taskkill /T` → `taskkill /T /F` on Windows).
 */

import { spawn, type ChildProcess } from "node:child_process";
import {
  promises as fs,
  closeSync,
  createWriteStream,
  mkdirSync,
  openSync,
  type WriteStream,
} from "node:fs";
import { join } from "node:path";
import { sanitizeShellOutput } from "./bash.js";

export type BackgroundTaskState = "running" | "finished" | "killed" | "error";

export interface BackgroundTask {
  task_id: string;
  agent_id: string;
  cmd: string;
  cwd: string;
  started_at: number;
  pid: number | undefined;
  state: BackgroundTaskState;
  /** Rolling tail capped at `maxOutputBytes`. Raw (sanitized) bytes. */
  rolling_output: Buffer;
  /** Temp-file path; always present for background tasks. */
  temp_file_path: string;
  /** Monotonic chunk sequence (per-task). */
  output_seq: number;
  exit_code: number | null;
  exit_signal: string | null;
  error: string | null;
  finished_at: number | null;
  duration_ms: number | null;
  /** True when any byte ever exceeded the rolling cap. */
  truncated: boolean;
}

export interface BackgroundBashRegistryOpts {
  maxOutputBytes: number;
  tempDir: string;
  finishedRetentionSec: number;
  preserveTempOnKill: boolean;
  killGraceMs: number;
  emit: (event: string, payload: Record<string, unknown>) => void;
}

export interface RegisterArgs {
  task_id: string;
  agent_id: string;
  cmd: string;
  cwd: string;
  child: ChildProcess;
}

export interface ListFilter {
  agent_id?: string;
  state?: "running" | "finished";
}

export interface KillOptions {
  signal?: "SIGTERM" | "SIGKILL";
}

export interface ReadTailResult {
  output: string;
  next_cursor: number;
  eof_reached: boolean;
  task_state: BackgroundTaskState;
  seq: number;
}

export interface ReadTailOptions {
  /** Max bytes returned in a single call. Defaults to 64 KiB. */
  max_bytes?: number;
}

/**
 * Opt-8 Item #17 — event-driven waiter, replaces the 50 ms follow-loop
 * in the monitor paths. Resolves as soon as a new chunk arrives past
 * `sinceSeq`, or the task leaves the `running` state, or the deadline
 * hits, or the signal aborts. Returns `undefined` for unknown task.
 */
export interface WaitForOptions {
  /**
   * Resolve only when a chunk with `task.output_seq > sinceSeq` arrives
   * (i.e. the caller has already seen up through `sinceSeq`). If
   * omitted, defaults to the task's current `output_seq`, so the waiter
   * returns on the NEXT chunk.
   */
  sinceSeq?: number;
  /** Milliseconds; if >0, cap the wait. */
  timeout_ms?: number;
  /** Optional abort — fires the waiter with `reason: "aborted"`. */
  signal?: AbortSignal;
}

export interface WaitForResult {
  reason: "chunk" | "finished" | "timeout" | "aborted" | "immediate";
  task_state: BackgroundTaskState;
  seq: number;
}

export interface BackgroundBashRegistry {
  register(args: RegisterArgs): BackgroundTask;
  get(task_id: string): BackgroundTask | undefined;
  list(filter?: ListFilter): BackgroundTask[];
  kill(task_id: string, opts?: KillOptions): Promise<{ killed: boolean; reason?: string }>;
  killByAgent(agent_id: string): Promise<string[]>;
  /**
   * S17 — Cursor-based tail. Reads bytes [cursor, cursor+max_bytes) from the
   * per-task temp file (or rolling buffer when the temp file is absent), and
   * returns the utf-8 string plus a new monotonic cursor. Returns undefined
   * for unknown `task_id`.
   */
  readTail(task_id: string, cursor: number, opts?: ReadTailOptions): Promise<ReadTailResult | undefined>;
  /** Opt-8 Item #17 — wait for next chunk/finish; event-driven, no polling. */
  waitFor(task_id: string, opts?: WaitForOptions): Promise<WaitForResult | undefined>;
  size(): number;
  shutdown(): Promise<void>;
}

interface InternalEntry {
  task: BackgroundTask;
  child: ChildProcess;
  writer: WriteStream | null;
  retentionTimer: NodeJS.Timeout | null;
  killed: boolean;
  /** Resolve when the child has reported exit (or we killed it). */
  exited: Promise<void>;
  /**
   * Opt-8 Item #17 — invoked after every chunk and every finalize
   * transition. Each waker is responsible for checking its own
   * condition and removing itself when done.
   */
  wakers: Set<() => void>;
}

const IS_WINDOWS = process.platform === "win32";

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
        /* */
      }
    }
  }
}

function treeKillHard(child: ChildProcess): void {
  if (!child.pid || child.exitCode !== null || child.signalCode) return;
  if (IS_WINDOWS) {
    try {
      spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore" });
    } catch {
      try {
        child.kill("SIGKILL");
      } catch {
        /* */
      }
    }
  } else {
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {
      try {
        child.kill("SIGKILL");
      } catch {
        /* */
      }
    }
  }
}

async function unlinkBestEffort(path: string): Promise<void> {
  try {
    await fs.unlink(path);
  } catch {
    /* ignore */
  }
}

export function createBackgroundBashRegistry(
  opts: BackgroundBashRegistryOpts,
): BackgroundBashRegistry {
  const entries = new Map<string, InternalEntry>();
  let shuttingDown = false;

  function tempPathFor(task_id: string): string {
    return join(opts.tempDir, `oni-bash-${task_id}.log`);
  }

  function appendRolling(task: BackgroundTask, sanitized: Buffer): void {
    if (sanitized.length === 0) return;
    const combined = Buffer.concat([task.rolling_output, sanitized]);
    if (combined.length <= opts.maxOutputBytes) {
      task.rolling_output = combined;
    } else {
      task.truncated = true;
      task.rolling_output = combined.subarray(combined.length - opts.maxOutputBytes);
    }
  }

  function scheduleRetentionExpiry(entry: InternalEntry): void {
    // Clear any prior timer.
    if (entry.retentionTimer) {
      clearTimeout(entry.retentionTimer);
      entry.retentionTimer = null;
    }
    const ms = Math.max(0, opts.finishedRetentionSec) * 1000;
    entry.retentionTimer = setTimeout(() => {
      // Drop from map; unlink temp file best-effort.
      entries.delete(entry.task.task_id);
      void unlinkBestEffort(entry.task.temp_file_path);
    }, ms);
    // Don't keep the process alive for retention-only reasons.
    entry.retentionTimer.unref?.();
  }

  function attachListeners(entry: InternalEntry): Promise<void> {
    const { task, child } = entry;
    const writer = entry.writer;

    const onChunk = (stream: "stdout" | "stderr", raw: Buffer): void => {
      const sanitized = sanitizeShellOutput(raw.toString("utf8"));
      const buf = Buffer.from(sanitized, "utf8");
      appendRolling(task, buf);
      if (writer && !writer.destroyed) {
        try {
          writer.write(buf);
        } catch {
          /* swallow — disk errors are non-fatal */
        }
      }
      task.output_seq += 1;
      try {
        opts.emit("bash_output_chunk", {
          task_id: task.task_id,
          agent_id: task.agent_id,
          stream,
          chunk: sanitized,
          seq: task.output_seq,
        });
      } catch {
        /* never let an emit error kill the child handler */
      }
      // Opt-8 Item #17 — wake any pending waitFor() callers. A snapshot
      // iteration guards against waker callbacks mutating the set.
      if (entry.wakers.size > 0) {
        for (const w of [...entry.wakers]) {
          try { w(); } catch { /* never let a waker throw kill the chunk path */ }
        }
      }
    };

    child.stdout?.on("data", (b: Buffer) => onChunk("stdout", b));
    child.stderr?.on("data", (b: Buffer) => onChunk("stderr", b));

    return new Promise<void>((resolve) => {
      const finalize = (code: number | null, signal: NodeJS.Signals | null): void => {
        // Guard against double-finalize.
        if (task.state !== "running") {
          resolve();
          return;
        }
        task.exit_code = typeof code === "number" ? code : null;
        task.exit_signal = signal ?? null;
        task.finished_at = Date.now();
        task.duration_ms = task.finished_at - task.started_at;
        if (entry.killed) task.state = "killed";
        else if (typeof code === "number") task.state = code === 0 ? "finished" : "finished";
        else task.state = "error";

        if (writer && !writer.destroyed) {
          try {
            writer.end();
          } catch {
            /* ignore */
          }
        }

        try {
          opts.emit("bash_task_finished", {
            task_id: task.task_id,
            agent_id: task.agent_id,
            exit_code: task.exit_code,
            exit_signal: task.exit_signal,
            duration_ms: task.duration_ms,
            truncated: task.truncated,
            temp_file_path: task.temp_file_path,
          });
        } catch {
          /* */
        }

        // Opt-8 Item #17 — wake any waitFor() callers before retention.
        if (entry.wakers.size > 0) {
          for (const w of [...entry.wakers]) {
            try { w(); } catch { /* never let a waker throw kill finalize */ }
          }
        }

        scheduleRetentionExpiry(entry);
        resolve();
      };

      child.on("error", (e) => {
        task.error = (e as Error).message ?? String(e);
        finalize(null, null);
      });
      child.on("exit", (code, signal) => finalize(code, signal));
    });
  }

  function register(args: RegisterArgs): BackgroundTask {
    if (shuttingDown) {
      throw new Error("registry is shutting down; refusing to register new task");
    }
    const temp_file_path = tempPathFor(args.task_id);
    let writer: WriteStream | null = null;
    try {
      mkdirSync(opts.tempDir, { recursive: true });
      closeSync(openSync(temp_file_path, "w"));
      writer = createWriteStream(temp_file_path, { flags: "a" });
      writer.on("error", () => {
        /* disk errors non-fatal; temp file becomes empty */
      });
    } catch {
      writer = null;
    }

    const task: BackgroundTask = {
      task_id: args.task_id,
      agent_id: args.agent_id,
      cmd: args.cmd,
      cwd: args.cwd,
      started_at: Date.now(),
      pid: args.child.pid ?? undefined,
      state: "running",
      rolling_output: Buffer.alloc(0),
      temp_file_path,
      output_seq: 0,
      exit_code: null,
      exit_signal: null,
      error: null,
      finished_at: null,
      duration_ms: null,
      truncated: false,
    };

    const entry: InternalEntry = {
      task,
      child: args.child,
      writer,
      retentionTimer: null,
      killed: false,
      exited: Promise.resolve(),
      wakers: new Set(),
    };
    entry.exited = attachListeners(entry);
    entries.set(args.task_id, entry);

    try {
      opts.emit("bash_task_started", {
        task_id: task.task_id,
        agent_id: task.agent_id,
        cmd: task.cmd,
        cwd: task.cwd,
        started_at: task.started_at,
      });
    } catch {
      /* */
    }

    return task;
  }

  function get(task_id: string): BackgroundTask | undefined {
    return entries.get(task_id)?.task;
  }

  function list(filter?: ListFilter): BackgroundTask[] {
    const out: BackgroundTask[] = [];
    for (const { task } of entries.values()) {
      if (filter?.agent_id && task.agent_id !== filter.agent_id) continue;
      if (filter?.state === "running" && task.state !== "running") continue;
      if (filter?.state === "finished" && task.state === "running") continue;
      out.push(task);
    }
    return out;
  }

  async function kill(
    task_id: string,
    opts2: KillOptions = {},
  ): Promise<{ killed: boolean; reason?: string }> {
    const entry = entries.get(task_id);
    if (!entry) return { killed: false, reason: "not_found" };
    if (entry.task.state !== "running") {
      return { killed: false, reason: "already_finished" };
    }
    entry.killed = true;
    const hardOnly = opts2.signal === "SIGKILL";
    if (hardOnly) {
      treeKillHard(entry.child);
    } else {
      treeKillSoft(entry.child);
      // Escalate after grace period.
      setTimeout(() => {
        if (entry.child.exitCode === null && !entry.child.signalCode) {
          treeKillHard(entry.child);
        }
      }, Math.max(0, opts.killGraceMs)).unref?.();
    }
    // Wait for exit before returning so callers can assume termination.
    await entry.exited;
    // Best-effort temp-file cleanup unless preserve_temp_on_kill is on.
    if (!opts.preserveTempOnKill) {
      await unlinkBestEffort(entry.task.temp_file_path);
    }
    return { killed: true };
  }

  async function killByAgent(agent_id: string): Promise<string[]> {
    const killed: string[] = [];
    const targets: string[] = [];
    for (const [id, e] of entries) {
      if (e.task.agent_id === agent_id && e.task.state === "running") {
        targets.push(id);
      }
    }
    for (const id of targets) {
      const r = await kill(id);
      if (r.killed) killed.push(id);
    }
    return killed;
  }

  function size(): number {
    return entries.size;
  }

  async function readTail(
    task_id: string,
    cursor: number,
    readOpts: ReadTailOptions = {},
  ): Promise<ReadTailResult | undefined> {
    const entry = entries.get(task_id);
    if (!entry) return undefined;
    const max = Math.max(1, readOpts.max_bytes ?? 64 * 1024);
    const startCursor = Math.max(0, Math.floor(cursor));

    // Preferred path: read from temp file between [startCursor, startCursor+max).
    let bytes: Buffer | null = null;
    try {
      const handle = await fs.open(entry.task.temp_file_path, "r");
      try {
        const buf = Buffer.alloc(max);
        const { bytesRead } = await handle.read(buf, 0, max, startCursor);
        bytes = bytesRead === buf.length ? buf : buf.subarray(0, bytesRead);
      } finally {
        await handle.close();
      }
    } catch {
      bytes = null;
    }

    // Fallback: rolling in-memory buffer. Cursor semantics are different here
    // — the rolling buffer is only the last `maxOutputBytes` of output, so
    // we clamp `cursor` at `rolling.length`.
    if (bytes === null) {
      const rolling = entry.task.rolling_output;
      const rollStart = Math.min(startCursor, rolling.length);
      const rollEnd = Math.min(rollStart + max, rolling.length);
      bytes = rolling.subarray(rollStart, rollEnd);
    }

    // Decode; if the tail slice ends mid-multibyte, `toString("utf8")` still
    // produces replacement chars. That's acceptable — callers can refetch
    // from the same next_cursor to drain subsequent reads.
    const output = bytes.toString("utf8");
    const next_cursor = startCursor + bytes.length;
    const eof_reached = bytes.length < max;
    return {
      output,
      next_cursor,
      eof_reached,
      task_state: entry.task.state,
      seq: entry.task.output_seq,
    };
  }

  async function waitFor(
    task_id: string,
    waitOpts: WaitForOptions = {},
  ): Promise<WaitForResult | undefined> {
    const entry = entries.get(task_id);
    if (!entry) return undefined;
    const sinceSeq = waitOpts.sinceSeq ?? entry.task.output_seq;
    // Fast path — condition already satisfied at call time.
    if (entry.task.state !== "running") {
      return { reason: "immediate", task_state: entry.task.state, seq: entry.task.output_seq };
    }
    if (entry.task.output_seq > sinceSeq) {
      return { reason: "immediate", task_state: entry.task.state, seq: entry.task.output_seq };
    }
    const signal = waitOpts.signal;
    if (signal?.aborted) {
      return { reason: "aborted", task_state: entry.task.state, seq: entry.task.output_seq };
    }
    return new Promise<WaitForResult>((resolve) => {
      let done = false;
      let timer: ReturnType<typeof setTimeout> | null = null;
      let onAbort: (() => void) | null = null;
      const cleanup = (): void => {
        entry.wakers.delete(tick);
        if (timer !== null) {
          clearTimeout(timer);
          timer = null;
        }
        if (signal && onAbort) {
          signal.removeEventListener("abort", onAbort);
        }
      };
      const tick = (): void => {
        if (done) return;
        if (entry.task.state !== "running") {
          done = true;
          cleanup();
          resolve({
            reason: "finished",
            task_state: entry.task.state,
            seq: entry.task.output_seq,
          });
          return;
        }
        if (entry.task.output_seq > sinceSeq) {
          done = true;
          cleanup();
          resolve({
            reason: "chunk",
            task_state: entry.task.state,
            seq: entry.task.output_seq,
          });
        }
      };
      entry.wakers.add(tick);
      if (
        waitOpts.timeout_ms !== undefined &&
        Number.isFinite(waitOpts.timeout_ms) &&
        waitOpts.timeout_ms > 0
      ) {
        timer = setTimeout(() => {
          if (done) return;
          done = true;
          cleanup();
          resolve({
            reason: "timeout",
            task_state: entry.task.state,
            seq: entry.task.output_seq,
          });
        }, waitOpts.timeout_ms);
        // Don't keep the process alive just for a monitor wait.
        timer.unref?.();
      }
      if (signal) {
        onAbort = () => {
          if (done) return;
          done = true;
          cleanup();
          resolve({
            reason: "aborted",
            task_state: entry.task.state,
            seq: entry.task.output_seq,
          });
        };
        signal.addEventListener("abort", onAbort, { once: true });
      }
    });
  }

  async function shutdown(): Promise<void> {
    if (shuttingDown) return;
    shuttingDown = true;
    // Clear retention timers first.
    for (const e of entries.values()) {
      if (e.retentionTimer) {
        clearTimeout(e.retentionTimer);
        e.retentionTimer = null;
      }
    }
    const running: string[] = [];
    for (const [id, e] of entries) {
      if (e.task.state === "running") running.push(id);
    }
    for (const id of running) {
      try {
        await kill(id, { signal: "SIGKILL" });
      } catch {
        /* best-effort */
      }
    }
    // Unlink remaining temp files (finished tasks whose retention timer
    // hasn't fired yet).
    const remainingFiles: string[] = [];
    for (const e of entries.values()) {
      remainingFiles.push(e.task.temp_file_path);
    }
    entries.clear();
    for (const p of remainingFiles) {
      await unlinkBestEffort(p);
    }
  }

  return { register, get, list, kill, killByAgent, readTail, waitFor, size, shutdown };
}
