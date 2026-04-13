/**
 * S06 — Hooks engine. Single dispatch authority for the subprocess hook
 * system. Closure factory; no classes.
 *
 * Flow:
 *   1. Look up hooks for the event in settings.
 *   2. Filter by `onlyOnRoles` and `matcher.tool/path` (matcher-before-spawn).
 *   3. Sequentially invoke each remaining hook via `runShellCommand`,
 *      piping the JSON payload on stdin and injecting ONI_* env vars.
 *   4. Parse stdout/exit-code/stderr via `parseHookResponse`.
 *   5. On `block` → append blocker, BREAK (remaining hooks skipped).
 *      On `error` + failMode=="block" → escalate to blocker, BREAK.
 *      On `error` + failMode=="log" → record, continue.
 *      On `allow` → continue; dispatch any stdout `emit` side-effects.
 *   6. Return `{allowed, blockers, errors, emitted}`.
 *
 * Hook-emitted side-effects are published via `emitDirect` (bypassing the
 * Pregel buffer) because hooks run inside node execution and consumers
 * expect mid-node events. They do NOT feed back into the hooks engine —
 * that would risk infinite loops (hook → emits event → triggers hook → ...).
 */

import type { Settings } from "../types.js";
import { filterHooksForContext, type FilterContext } from "./filter.js";
import { parseHookResponse } from "./response.js";
import { extractPathArg } from "../permissions/rules.js";
import { getProcessEnvSnapshot } from "../config.js";
import type {
  HookDispatchResult,
  HookEventName,
  HookPayload,
  HookSpec,
  RunShellCommandOpts,
  RunShellCommandResult,
} from "./types.js";

// ---------------------------------------------------------------------------
// Factory opts
// ---------------------------------------------------------------------------

export interface HooksEngineOpts {
  /** Called per `run()` so settings hot-reload is observable. */
  getSettings: () => Settings;
  /**
   * Pregel-stream event writer. Kept in opts for parity with other closures
   * that accept both; S06 uses `emitDirect` for all hook events because the
   * engine is invoked from inside node bodies (see S05's emitDirect lesson).
   */
  emit: (event: string, payload: Record<string, unknown>) => void;
  /**
   * Direct event emitter that bypasses Pregel buffering. Used for all
   * `hook_*` lifecycle events and for hook-emitted side-effects.
   */
  emitDirect: (event: string, payload: Record<string, unknown>) => void;
  /**
   * Subprocess spawn primitive. Spec §T8: direct child_process.spawn with
   * process-tree kill on timeout (reuses S04's patterns). Implementation
   * lives in main.ts (or a dedicated `runShellCommand.ts`).
   */
  runShellCommand: (cmd: string, opts: RunShellCommandOpts) => Promise<RunShellCommandResult>;
}

export interface HooksEngine {
  run(event: HookEventName, payload: HookPayload): Promise<HookDispatchResult>;
  list(event?: HookEventName): Array<{ event: HookEventName; name: string; spec: HookSpec }>;
  /**
   * S12a — produce a new HooksEngine for a subagent runtime. By default the
   * fork inherits the parent's `getSettings` so hook config stays reactive
   * across hot-reload. Pass `{ inherit: false }` to return an engine whose
   * settings report no hooks (empty events map). Callers may override
   * `emit`, `emitDirect`, and `runShellCommand` to point at the child
   * runtime's wires — defaults reuse the parent's hooks.
   */
  fork(overrides?: {
    inherit?: boolean;
    emit?: HooksEngineOpts["emit"];
    emitDirect?: HooksEngineOpts["emitDirect"];
    runShellCommand?: HooksEngineOpts["runShellCommand"];
  }): HooksEngine;
}

// ---------------------------------------------------------------------------
// Internals
// ---------------------------------------------------------------------------

/** Derive a short friendly name from a command string. */
function deriveName(cmd: string): string {
  const trimmed = cmd.trim();
  if (trimmed.length === 0) return "hook";
  // First whitespace-separated token, truncated to 40 chars.
  const first = trimmed.split(/\s+/, 1)[0]!;
  return first.length > 40 ? first.slice(0, 40) + "..." : first;
}

/** Shallow-copy the environment snapshot via the central config accessor. */
function envSnapshot(): Record<string, string> {
  const out: Record<string, string> = {};
  const src = getProcessEnvSnapshot() as NodeJS.ProcessEnv;
  for (const [k, v] of Object.entries(src)) {
    if (typeof v === "string") out[k] = v;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Factory
// ---------------------------------------------------------------------------

export function createHooksEngine(opts: HooksEngineOpts): HooksEngine {
  function getEventsMap(): Record<string, HookSpec[]> {
    const s = opts.getSettings();
    return (s.hooks?.events ?? {}) as Record<string, HookSpec[]>;
  }

  function listImpl(event?: HookEventName): Array<{
    event: HookEventName;
    name: string;
    spec: HookSpec;
  }> {
    const events = getEventsMap();
    const out: Array<{ event: HookEventName; name: string; spec: HookSpec }> = [];
    if (event) {
      const arr = events[event] ?? [];
      for (const spec of arr) {
        out.push({ event, name: spec.name ?? deriveName(spec.command), spec });
      }
      return out;
    }
    for (const [ev, arr] of Object.entries(events)) {
      for (const spec of arr ?? []) {
        out.push({
          event: ev as HookEventName,
          name: spec.name ?? deriveName(spec.command),
          spec,
        });
      }
    }
    return out;
  }

  async function runImpl(
    event: HookEventName,
    payload: HookPayload,
  ): Promise<HookDispatchResult> {
    const settings = opts.getSettings();
    const hookCfg = settings.hooks;
    const defaultTimeout = hookCfg?.default_timeout_ms ?? 600_000;
    const failMode = hookCfg?.fail_mode ?? "log";
    const all = getEventsMap();
    const rawSpecs = (all[event] ?? []) as HookSpec[];

    // Matcher-before-spawn.
    const filterCtx: FilterContext = { agent_role: payload.agent_role };
    if (typeof payload.tool === "string") filterCtx.tool = payload.tool;
    const pathCandidate = extractPathArg(payload.args);
    if (typeof pathCandidate === "string") filterCtx.path = pathCandidate;

    const specs = filterHooksForContext(rawSpecs, filterCtx);

    const result: HookDispatchResult = {
      allowed: true,
      blockers: [],
      errors: [],
      emitted: [],
    };

    const envBase = envSnapshot();

    for (const spec of specs) {
      const name = spec.name ?? deriveName(spec.command);
      opts.emitDirect("hook_started", {
        event,
        hook_name: name,
        agent_id: payload.agent_id,
      });
      const started = Date.now();

      const env: Record<string, string> = {
        ...envBase,
        ...(spec.env ?? {}),
        ONI_HOOK_EVENT: event,
        ONI_AGENT_ID: payload.agent_id,
        ONI_AGENT_ROLE: payload.agent_role,
      };
      if (payload.parent_agent_id) {
        env.ONI_PARENT_AGENT_ID = payload.parent_agent_id;
      }
      const cwd = spec.cwd ?? payload.cwd;
      const timeout = spec.timeout_ms ?? defaultTimeout;

      let cmdResult: RunShellCommandResult;
      try {
        cmdResult = await opts.runShellCommand(spec.command, {
          cwd,
          env,
          stdin: JSON.stringify(payload),
          timeout_ms: timeout,
        });
      } catch (e) {
        // Treat spawn errors as errored hook. Honor failMode.
        const msg = (e as Error).message ?? String(e);
        opts.emitDirect("hook_error", {
          event,
          hook_name: name,
          agent_id: payload.agent_id,
          error: `spawn_failed: ${msg}`,
        });
        result.errors.push({ name, error: `spawn_failed: ${msg}` });
        if (failMode === "block") {
          result.allowed = false;
          result.blockers.push({ name, reason: `spawn_failed: ${msg}` });
          break;
        }
        continue;
      }

      const parsed = parseHookResponse(cmdResult, failMode);
      const duration = Date.now() - started;

      // Dispatch emit side-effects regardless of block/allow — spec behavior.
      if (parsed.emit && parsed.emit.length > 0) {
        for (const e of parsed.emit) {
          opts.emitDirect(e.name, e.payload);
          result.emitted.push(e);
        }
      }

      if (parsed.outcome === "block") {
        opts.emitDirect("hook_blocked", {
          event,
          hook_name: name,
          agent_id: payload.agent_id,
          reason: parsed.reason ?? "blocked",
          ...(parsed.exit_code !== undefined ? { exit_code: parsed.exit_code } : {}),
          duration_ms: duration,
        });
        result.allowed = false;
        const blocker: { name: string; reason: string; exit_code?: number } = {
          name,
          reason: parsed.reason ?? "blocked",
        };
        if (parsed.exit_code !== undefined) blocker.exit_code = parsed.exit_code;
        result.blockers.push(blocker);
        break;
      }

      if (parsed.outcome === "error") {
        opts.emitDirect("hook_error", {
          event,
          hook_name: name,
          agent_id: payload.agent_id,
          error: parsed.reason ?? "hook_error",
          ...(parsed.exit_code !== undefined ? { exit_code: parsed.exit_code } : {}),
          ...(parsed.timed_out ? { timed_out: true } : {}),
          duration_ms: duration,
        });
        const errEntry: { name: string; error: string; exit_code?: number } = {
          name,
          error: parsed.reason ?? "hook_error",
        };
        if (parsed.exit_code !== undefined) errEntry.exit_code = parsed.exit_code;
        result.errors.push(errEntry);
        if (failMode === "block") {
          result.allowed = false;
          const blocker: { name: string; reason: string; exit_code?: number } = {
            name,
            reason: parsed.reason ?? "hook_error",
          };
          if (parsed.exit_code !== undefined) blocker.exit_code = parsed.exit_code;
          result.blockers.push(blocker);
          break;
        }
        continue;
      }

      opts.emitDirect("hook_finished", {
        event,
        hook_name: name,
        agent_id: payload.agent_id,
        status: "ok",
        duration_ms: duration,
      });
    }

    return result;
  }

  function forkImpl(overrides?: {
    inherit?: boolean;
    emit?: HooksEngineOpts["emit"];
    emitDirect?: HooksEngineOpts["emitDirect"];
    runShellCommand?: HooksEngineOpts["runShellCommand"];
  }): HooksEngine {
    const inherit = overrides?.inherit !== false;
    const childGetSettings: HooksEngineOpts["getSettings"] = inherit
      ? opts.getSettings
      : () => {
          const s = opts.getSettings();
          return { ...s, hooks: { ...(s.hooks ?? {}), events: {} as Settings["hooks"]["events"] } };
        };
    return createHooksEngine({
      getSettings: childGetSettings,
      emit: overrides?.emit ?? opts.emit,
      emitDirect: overrides?.emitDirect ?? opts.emitDirect,
      runShellCommand: overrides?.runShellCommand ?? opts.runShellCommand,
    });
  }

  return { run: runImpl, list: listImpl, fork: forkImpl };
}
