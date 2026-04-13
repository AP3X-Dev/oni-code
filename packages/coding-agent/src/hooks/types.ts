/**
 * S06 — Hooks system. Shared types for the subprocess hook engine.
 *
 * Hooks are shell commands registered in `settings.hooks.events` that fire at
 * named lifecycle checkpoints. Each hook receives a JSON payload on stdin and
 * may veto the operation by exiting with code 2. See
 * `docs/superpowers/specs/2026-04-12-s06-hooks.md` for the full design.
 */

import type { AgentRoleLike } from "../types.js";

/**
 * Lifecycle checkpoint names. Ten active events in S06; five reserved for
 * S12/S13 (the swarm slices). Reserved names are declared here so S06
 * consumers can't dispatch them accidentally yet extensions can match on them
 * once S12/S13 populate.
 */
export type HookEventName =
  // Active in S06:
  | "PreToolUse"
  | "PostToolUse"
  | "PostToolUseFailure"
  | "PreCompact"
  | "PostCompact"
  | "UserPromptSubmit"
  | "SessionStart"
  | "SessionEnd"
  | "TurnStart"
  | "TurnEnd"
  // Active in S11 — task lifecycle hooks. TaskCreated is vetoable; the rest
  // are observational (veto ignored).
  | "TaskCreated"
  | "TaskUpdated"
  | "TaskCompleted"
  | "TaskFailed"
  | "TaskCancelled"
  // Reserved — declared but never dispatched by S06 code:
  | "SubagentStart"
  | "SubagentStop"
  | "SubagentMessage"
  | "SwarmTopologyStart"
  | "SwarmTopologyEnd";

/**
 * A hook spec registered in settings. `command` is the shell command to run;
 * `matcher` is an optional pre-filter so we never spawn a subprocess for
 * events the user didn't intend this hook to observe.
 */
export interface HookSpec {
  /** Friendly name; auto-derived from the command if absent. */
  name?: string;
  /** Shell command to execute. */
  command: string;
  /** Optional pre-filter. Tool events only evaluate tool/path matchers. */
  matcher?: {
    tool?: string | string[];
    path?: string | string[];
  };
  /** Role scope. Absent/empty → all roles. */
  onlyOnRoles?: AgentRoleLike[];
  /** Per-hook timeout override. Falls back to `settings.hooks.default_timeout_ms`. */
  timeout_ms?: number;
  /** Extra env vars passed to the subprocess. Merged over the base env. */
  env?: Record<string, string>;
  /** Per-hook cwd. Defaults to `payload.cwd`. */
  cwd?: string;
}

/**
 * Common fields present on every hook payload. Event-specific additions are
 * merged in (discriminated via the `event` field).
 */
export interface HookPayloadBase {
  event: HookEventName;
  agent_id: string;
  agent_role: AgentRoleLike;
  parent_agent_id: string | null;
  session_id: string;
  turn_index: number;
  cwd: string;
  timestamp: number;
}

/** Full hook payload — base + event-specific fields as an open map. */
export type HookPayload = HookPayloadBase & Record<string, unknown>;

/**
 * Result of dispatching one event (which may invoke multiple hooks
 * sequentially). `allowed` is false if any hook blocked; `blockers` carries
 * the blocker details; `errors` records non-blocking errors (failMode=log);
 * `emitted` records any stdout `emit` side-effects dispatched via emitDirect.
 */
export interface HookDispatchResult {
  allowed: boolean;
  blockers: Array<{ name: string; reason: string; exit_code?: number }>;
  errors: Array<{ name: string; error: string; exit_code?: number }>;
  emitted: Array<{ name: string; payload: Record<string, unknown> }>;
}

/**
 * Options for the `runShellCommand` dep (the subprocess spawn primitive).
 * Implementations enforce the timeout via process-tree kill; the returned
 * `timed_out: true` signals a timeout distinct from a non-zero exit.
 */
export interface RunShellCommandOpts {
  cwd: string;
  env: Record<string, string>;
  stdin: string;
  timeout_ms: number;
  signal?: AbortSignal;
}

export interface RunShellCommandResult {
  /** `null` iff the process was killed (timeout or external). */
  exit_code: number | null;
  stdout: string;
  stderr: string;
  signal?: string;
  timed_out?: boolean;
}

/**
 * Parsed outcome of one hook invocation, derived from the subprocess result
 * via `parseHookResponse`. The engine's dispatch loop consumes this.
 */
export interface ParsedHookResponse {
  outcome: "allow" | "block" | "error";
  reason?: string;
  exit_code?: number;
  emit?: Array<{ name: string; payload: Record<string, unknown> }>;
  timed_out?: boolean;
}

/** `settings.hooks.fail_mode`. */
export type HookFailMode = "log" | "block";

/**
 * Settings sub-block stored on `Settings.hooks`. Added additively in T1.
 */
export interface HooksSettings {
  /** Default timeout per hook (10 min default — matches Claude Code). */
  default_timeout_ms: number;
  /**
   * Behavior for errored hooks (non-zero non-2 exit, parse errors, timeouts).
   * `"log"` (default) — record error, continue the event. `"block"` —
   * escalate errors to blockers so the dispatching operation halts.
   */
  fail_mode: HookFailMode;
  /** Per-event hook lists. Missing / empty keys = no hooks for that event. */
  events: Partial<Record<HookEventName, HookSpec[]>>;
}
