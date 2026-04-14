/**
 * Subagent orchestration ops extracted from `AgentRuntime`. Part of
 * the runtime-internals refactor
 * (`clean-room/parity/runtime-internals-refactor-prp.md`).
 *
 * Each function takes the parent `AgentRuntime` as its first
 * parameter and reads its state via the typed `_internals()` /
 * `_internalsMut()` contract. Runtime methods of the same name are
 * thin pass-throughs so the public surface stays unchanged.
 */

import type { AgentRuntime } from "../runtime.js";
import type {
  Settings,
  SpawnSubagentArgs,
  SubagentExecutionMode,
  SubagentHandle,
  SubagentStatus,
} from "../types.js";

/**
 * S12b — reconstruct an AgentRuntime instance for a previously-orphaned
 * subagent whose runtime instance was lost (crash-resume). Binds the new
 * runtime to the subagent's original thread so the SessionStore lineage
 * carries through. Returns a fresh handle (status: running).
 */
export async function resumeSubagent(
  runtime: AgentRuntime,
  args: { subagent_id: string },
): Promise<SubagentHandle> {
  const internals = runtime._internals();
  const mut = runtime._internalsMut();
  if (!internals.deps.subagentFactory) {
    throw new Error("ESUBAGENT_NOT_WIRED: runtime.resumeSubagent requires a subagentFactory dep");
  }
  const slot = internals.resumableSubagents.get(args.subagent_id);
  if (!slot) {
    throw new Error(
      `ESUBAGENT_NOT_RESUMABLE: no pending subagent with id ${args.subagent_id}`,
    );
  }
  const { buildHandleMeta } = await import("./spawn.js");
  const { createEventBridge } = await import("./event-bridge.js");

  const turnEndWaiters: Array<() => void> = [];
  const bridge = createEventBridge({
    subagent_id: slot.subagent_id,
    subagent_thread_id: slot.subagent_thread_id,
    parentEmit: internals.deps.emit,
    onEvent: (event) => {
      if ((event as { type?: string }).type === "turn_end") {
        const waiters = turnEndWaiters.splice(0, turnEndWaiters.length);
        for (const fn of waiters) {
          try { fn(); } catch { /* */ }
        }
      }
    },
  });

  const metaArgs: {
    subagent_id: string;
    subagent_thread_id: string;
    parent_agent_id: string;
    parent_thread_id: string;
    agent_role: "subagent" | "coordinator";
    execution_mode: SubagentExecutionMode;
    metadata?: Record<string, unknown>;
    task_id?: string;
  } = {
    subagent_id: slot.subagent_id,
    subagent_thread_id: slot.subagent_thread_id,
    parent_agent_id: internals.agentId,
    parent_thread_id: slot.parent_thread_id,
    agent_role: slot.agent_role,
    execution_mode: slot.execution_mode,
  };
  if (slot.metadata !== undefined) metaArgs.metadata = slot.metadata;
  if (slot.task_id !== undefined) metaArgs.task_id = slot.task_id;
  const meta = buildHandleMeta(metaArgs);
  if (slot.worktree_path !== undefined) meta.worktree_path = slot.worktree_path;

  let terminalResolve:
    | ((v: {
        status: "completed" | "failed" | "aborted";
        halt_reason?: string;
        summary?: string;
      }) => void)
    | null = null;
  const terminalPromise = new Promise<{
    status: "completed" | "failed" | "aborted";
    halt_reason?: string;
    summary?: string;
  }>((resolve) => {
    terminalResolve = resolve;
  });
  const sessionStore = internals.deps.sessionStore;
  const markTerminalFn = async (
    status: "completed" | "failed" | "aborted",
    halt_reason?: string,
    summary?: string,
  ): Promise<void> => {
    const h = internals.subagents.get(slot.subagent_id);
    if (!h) return;
    if (
      h.meta.status === "completed" ||
      h.meta.status === "failed" ||
      h.meta.status === "aborted"
    ) {
      return;
    }
    h.meta.status = status;
    h.meta.last_event_at = new Date().toISOString();
    if (halt_reason !== undefined) h.meta.halt_reason = halt_reason;
    if (summary !== undefined) h.meta.summary = summary;
    if (sessionStore) {
      try {
        sessionStore.appendEntry({
          thread_id: internals.activeThreadId,
          parent_id: sessionStore.getLeaf(internals.activeThreadId),
          kind: status === "aborted" ? "subagent_aborted" : "subagent_end",
          payload: {
            subagent_id: slot.subagent_id,
            subagent_thread_id: slot.subagent_thread_id,
            status,
            ...(halt_reason !== undefined ? { halt_reason } : {}),
            ...(summary !== undefined ? { summary } : {}),
            ended_at: Date.now(),
            resumed: true,
          },
        });
      } catch {
        /* best-effort */
      }
    }
    internals.deps.emit({
      type: status === "aborted" ? "subagent_aborted" : "subagent_end",
      subagent_id: slot.subagent_id,
      subagent_thread_id: slot.subagent_thread_id,
      status,
      ...(halt_reason !== undefined ? { halt_reason } : {}),
      ...(summary !== undefined ? { summary } : {}),
    });
    bridge.detach();
    for (const fn of h.cleanup) {
      try { await fn(); } catch { /* */ }
    }
    // #19 — evict from live `_subagents` into the bounded completed-log
    // once cleanup has drained. Post-terminal reads (list/wait/prune)
    // fall back to the log; live Map carries only non-terminal handles.
    mut.moveToCompleted(slot.subagent_id);
    terminalResolve?.({
      status,
      ...(halt_reason !== undefined ? { halt_reason } : {}),
      ...(summary !== undefined ? { summary } : {}),
    });
  };

  const settings = internals.deps.settings as Settings;
  const parentMode =
    internals.deps.permissionManager?.getMode()
    ?? settings?.permissions?.mode
    ?? "interactive";
  const factoryReq = {
    subagent_id: slot.subagent_id,
    subagent_thread_id: slot.subagent_thread_id,
    parent_agent_id: internals.agentId,
    parent_thread_id: slot.parent_thread_id,
    agent_role: slot.agent_role,
    execution_mode: slot.execution_mode,
    settings,
    tool_allowlist: slot.tool_allowlist ?? (internals.deps.listParentTools?.() ?? []).slice(),
    permission_rules_patch: [],
    permission_mode: slot.permission_mode ?? parentMode,
    prompt: slot.prompt ?? "",
    parentEmit: bridge.subagentEmit,
    onTerminal: (status: "completed" | "failed" | "aborted", halt_reason?: string, summary?: string) => {
      void markTerminalFn(status, halt_reason, summary);
    },
    timeout_ms: settings?.subagent?.default_timeout_ms ?? 600_000,
  };

  const factoryResult = await internals.deps.subagentFactory(factoryReq);
  mut.registerSubagent({
    meta,
    runtime: factoryResult.runtime,
    cleanup: [factoryResult.cleanup],
    terminalPromise,
    markTerminal: markTerminalFn,
    turnEndWaiters,
  });
  void factoryResult.runPromise.then(
    (res) => markTerminalFn(res.status, res.halt_reason, res.summary),
    (err) => markTerminalFn("failed", (err as Error).message ?? "factory_error"),
  );
  mut.dropResumable(slot.subagent_id);
  internals.deps.emit({
    type: "subagent_resumed",
    subagent_id: slot.subagent_id,
    subagent_thread_id: slot.subagent_thread_id,
    parent_agent_id: internals.agentId,
    execution_mode: slot.execution_mode,
  });
  return { ...meta };
}

/**
 * S12-minimal — spawn a subagent under this runtime. Validates caps,
 * permission narrowing, and tool allowlist subset; persists
 * `thread_create` + `subagent_spawn` SessionEntries; delegates
 * runtime construction to the injected `subagentFactory`; in sync
 * mode awaits the subagent's terminal transition and returns a
 * completion report.
 *
 * Errors throw with stable codes: EPERMISSION_ESCALATION,
 * EAGENT_TOOLS_ESCALATION, ESUBAGENT_CAP, ESUBAGENT_DEPTH,
 * ESUBAGENT_NOT_WIRED, ENOT_IMPLEMENTED_YET (async/worktree),
 * EHOOK_BLOCKED (SubagentStart veto).
 */
export async function spawnSubagent(
  runtime: AgentRuntime,
  args: SpawnSubagentArgs,
): Promise<{
  subagent_id: string;
  subagent_thread_id: string;
  status: "completed" | "failed" | "aborted" | "running" | "backgrounded";
  halt_reason?: string;
  summary?: string;
}> {
  const {
    buildHandleMeta,
    buildSubagentSettings,
    computeDefaultAllowlist,
    newSpawnIds,
    validateCaps,
    validateExecutionMode,
    validatePermissionNarrowing,
    validateToolAllowlist,
  } = await import("./spawn.js");
  const { createEventBridge } = await import("./event-bridge.js");

  const internals = runtime._internals();
  const mut = runtime._internalsMut();
  if (!internals.deps.subagentFactory) {
    throw new Error("ESUBAGENT_NOT_WIRED: runtime.spawnSubagent requires a subagentFactory dep");
  }
  const settings = internals.deps.settings;
  const subSettings = settings?.subagent;
  if (!subSettings || subSettings.enabled === false) {
    throw new Error("ESUBAGENT_DISABLED: settings.subagent.enabled is false");
  }

  // --- 1. Execution mode gate (sync / async / worktree). --------------
  const execMode = validateExecutionMode(args.execution_mode);
  if (execMode === "worktree" && !args.worktree_path) {
    throw new Error(
      'EWORKTREE_PATH_REQUIRED: execution_mode "worktree" requires a worktree_path',
    );
  }

  // --- 2. Permission narrowing on mode override. ----------------------
  const parentMode = internals.deps.permissionManager?.getMode()
    ?? settings?.permissions?.mode
    ?? "interactive";
  validatePermissionNarrowing(parentMode, args.permission_mode);

  // --- 3. Tool allowlist subset check. --------------------------------
  const parentTools = internals.deps.listParentTools?.() ?? [];
  const effectiveParentTools =
    args.metadata && typeof (args.metadata as Record<string, unknown>).coordinator_id === "string"
      ? [
          ...parentTools,
          "ScratchpadRead",
          "ScratchpadWrite",
          "ScratchpadAppend",
          "ScratchpadDelete",
        ]
      : parentTools;
  validateToolAllowlist(effectiveParentTools, args.tool_allowlist);

  // --- 4. Caps. -------------------------------------------------------
  const currentLineageDepth = internals.computeCurrentLineageDepth();
  validateCaps({
    currentDirectChildren: internals.subagents.size,
    maxConcurrentDirect: subSettings.max_concurrent_direct,
    currentLineageDepth,
    maxLineageDepth: subSettings.max_lineage_depth,
  });

  // --- 5. SubagentStart hook veto (before any state change). ----------
  if (internals.deps.hooksEngine) {
    const payload = {
      ...internals.buildHookPayload("SubagentStart"),
      prompt: args.prompt,
      agent_role: args.agent_role ?? "subagent",
    };
    const result = await internals.deps.hooksEngine.run("SubagentStart", payload).catch(() => null);
    if (result && !result.allowed) {
      const reason = result.blockers[0]?.reason ?? "blocked";
      throw new Error(`EHOOK_BLOCKED: SubagentStart veto (${reason})`);
    }
  }

  // --- 5b. Worktree creation (S12b). -----------------------------------
  let resolvedWorktreePath: string | undefined;
  if (execMode === "worktree") {
    const wt = await import("./worktree.js");
    try {
      resolvedWorktreePath = wt.resolveWorktreePath(
        runtime.cwd,
        args.worktree_path!,
        subSettings.worktree_base_path ?? ".oni/worktrees",
      );
      await wt.createWorktree(runtime.cwd, resolvedWorktreePath);
    } catch (e) {
      if (e instanceof wt.WorktreeError) {
        throw new Error(`${e.code}: ${e.message}`);
      }
      throw e;
    }
  }

  // --- 6. Compute spawn inputs. ---------------------------------------
  const ids = newSpawnIds();
  const childSettings = buildSubagentSettings(settings as Settings, args);
  const effectiveAllowlist = args.tool_allowlist ?? computeDefaultAllowlist(
    effectiveParentTools,
    subSettings.strip_tools_by_default ?? [],
  );

  // --- 7. Persist thread_create + subagent_spawn SessionEntries. ------
  const sessionStore = internals.deps.sessionStore;
  if (sessionStore) {
    try {
      if (!sessionStore.get(ids.subagent_thread_id)) {
        sessionStore.create({
          id: ids.subagent_thread_id,
          cwd: runtime.cwd,
          model: "mock",
        });
      }
      sessionStore.appendEntry({
        thread_id: internals.activeThreadId,
        parent_id: sessionStore.getLeaf(internals.activeThreadId),
        kind: "thread_create",
        payload: {
          thread_id: ids.subagent_thread_id,
          parent_thread_id: internals.activeThreadId,
          agent_id: ids.subagent_id,
          parent_agent_id: internals.agentId,
          agent_role: args.agent_role ?? "subagent",
          created_at: Date.now(),
        },
      });
      sessionStore.appendEntry({
        thread_id: internals.activeThreadId,
        parent_id: sessionStore.getLeaf(internals.activeThreadId),
        kind: "subagent_spawn",
        payload: {
          subagent_id: ids.subagent_id,
          subagent_thread_id: ids.subagent_thread_id,
          parent_agent_id: internals.agentId,
          execution_mode: execMode,
          tool_allowlist: effectiveAllowlist,
          permission_mode: args.permission_mode ?? parentMode,
          prompt: args.prompt,
          ...(resolvedWorktreePath !== undefined ? { worktree_path: resolvedWorktreePath } : {}),
          ...(args.metadata !== undefined ? { metadata: args.metadata } : {}),
          ...(args.task_id !== undefined ? { task_id: args.task_id } : {}),
        },
      });
    } catch {
      /* best-effort — spawn still proceeds */
    }
  }

  // --- 8. Build bridge + handle meta. ---------------------------------
  const turnEndWaiters: Array<() => void> = [];
  const bridge = createEventBridge({
    subagent_id: ids.subagent_id,
    subagent_thread_id: ids.subagent_thread_id,
    parentEmit: internals.deps.emit,
    onEvent: (event) => {
      if ((event as { type?: string }).type === "turn_end") {
        const waiters = turnEndWaiters.splice(0, turnEndWaiters.length);
        for (const fn of waiters) {
          try { fn(); } catch { /* */ }
        }
      }
    },
  });
  const meta = buildHandleMeta({
    subagent_id: ids.subagent_id,
    subagent_thread_id: ids.subagent_thread_id,
    parent_agent_id: internals.agentId,
    parent_thread_id: internals.activeThreadId,
    agent_role: args.agent_role ?? "subagent",
    execution_mode: execMode,
    ...(args.metadata !== undefined ? { metadata: args.metadata } : {}),
    ...(args.task_id !== undefined ? { task_id: args.task_id } : {}),
  });
  if (resolvedWorktreePath !== undefined) meta.worktree_path = resolvedWorktreePath;

  // --- 9. Terminal transition plumbing. --------------------------------
  let terminalResolve: ((v: { status: "completed" | "failed" | "aborted"; halt_reason?: string; summary?: string }) => void) | null = null;
  const terminalPromise = new Promise<{
    status: "completed" | "failed" | "aborted";
    halt_reason?: string;
    summary?: string;
  }>((resolve) => {
    terminalResolve = resolve;
  });
  const markTerminalFn = async (
    status: "completed" | "failed" | "aborted",
    halt_reason?: string,
    summary?: string,
  ): Promise<void> => {
    const handleEntry = internals.subagents.get(ids.subagent_id);
    if (!handleEntry) return;
    if (
      handleEntry.meta.status === "completed" ||
      handleEntry.meta.status === "failed" ||
      handleEntry.meta.status === "aborted"
    ) {
      return;
    }
    handleEntry.meta.status = status;
    handleEntry.meta.last_event_at = new Date().toISOString();
    if (halt_reason !== undefined) handleEntry.meta.halt_reason = halt_reason;
    if (summary !== undefined) handleEntry.meta.summary = summary;
    if (sessionStore) {
      try {
        sessionStore.appendEntry({
          thread_id: internals.activeThreadId,
          parent_id: sessionStore.getLeaf(internals.activeThreadId),
          kind: status === "aborted" ? "subagent_aborted" : "subagent_end",
          payload: {
            subagent_id: ids.subagent_id,
            subagent_thread_id: ids.subagent_thread_id,
            status,
            ...(halt_reason !== undefined ? { halt_reason } : {}),
            ...(summary !== undefined ? { summary } : {}),
            ended_at: Date.now(),
          },
        });
      } catch {
        /* best-effort */
      }
    }
    internals.deps.emit({
      type: status === "aborted" ? "subagent_aborted" : "subagent_end",
      subagent_id: ids.subagent_id,
      subagent_thread_id: ids.subagent_thread_id,
      status,
      ...(halt_reason !== undefined ? { halt_reason } : {}),
      ...(summary !== undefined ? { summary } : {}),
    });
    if (resolvedWorktreePath !== undefined) {
      internals.deps.emit({
        type: "subagent_worktree_finalizable",
        subagent_id: ids.subagent_id,
        subagent_thread_id: ids.subagent_thread_id,
        worktree_path: resolvedWorktreePath,
        status,
      });
    }
    bridge.detach();
    for (const fn of handleEntry.cleanup) {
      try {
        await fn();
      } catch {
        /* best-effort */
      }
    }
    // #19 — evict from live `_subagents` into the bounded completed-log.
    // See the resume-path markTerminalFn for the contract note.
    mut.moveToCompleted(ids.subagent_id);
    terminalResolve?.({ status, ...(halt_reason !== undefined ? { halt_reason } : {}), ...(summary !== undefined ? { summary } : {}) });
  };

  // --- 10. Delegate to factory to construct child runtime. ------------
  const factoryResult = await internals.deps.subagentFactory({
    subagent_id: ids.subagent_id,
    subagent_thread_id: ids.subagent_thread_id,
    parent_agent_id: internals.agentId,
    parent_thread_id: internals.activeThreadId,
    agent_role: args.agent_role ?? "subagent",
    execution_mode: execMode,
    settings: childSettings,
    tool_allowlist: [...effectiveAllowlist],
    permission_rules_patch: args.permission_rules_patch ?? [],
    permission_mode: args.permission_mode ?? parentMode,
    prompt: args.prompt,
    ...(args.system_prompt !== undefined ? { system_prompt: args.system_prompt } : {}),
    ...(args.model !== undefined ? { model: args.model } : {}),
    ...(args.metadata !== undefined ? { metadata: args.metadata } : {}),
    ...(args.task_id !== undefined ? { task_id: args.task_id } : {}),
    ...(resolvedWorktreePath !== undefined ? { cwd_override: resolvedWorktreePath } : {}),
    parentEmit: bridge.subagentEmit,
    onTerminal: (status, halt_reason, summary) => {
      void markTerminalFn(status, halt_reason, summary);
    },
    timeout_ms: args.timeout_ms ?? subSettings.default_timeout_ms,
  });

  // --- 11. Register handle. -------------------------------------------
  mut.registerSubagent({
    meta,
    runtime: factoryResult.runtime,
    cleanup: [factoryResult.cleanup],
    terminalPromise,
    markTerminal: markTerminalFn,
    turnEndWaiters,
  });

  // S14 — if abort fired DURING spawn, flip to terminal immediately.
  if (internals.isAborted) {
    try {
      factoryResult.runtime.abort();
    } catch {
      /* best-effort */
    }
    void markTerminalFn("aborted", "parent_abort");
  }

  internals.deps.emit({
    type: "subagent_spawned",
    subagent_id: ids.subagent_id,
    subagent_thread_id: ids.subagent_thread_id,
    parent_agent_id: internals.agentId,
    agent_role: meta.agent_role,
    execution_mode: execMode,
    tool_allowlist: effectiveAllowlist,
  });

  // --- 12. Couple factory's runPromise with terminal transition. ------
  void factoryResult.runPromise.then(
    (res) => markTerminalFn(res.status, res.halt_reason, res.summary),
    (err) => markTerminalFn("failed", (err as Error).message ?? "factory_error"),
  );

  // --- 13. Async mode: return running handle immediately. -------------
  if (execMode === "async") {
    return {
      subagent_id: ids.subagent_id,
      subagent_thread_id: ids.subagent_thread_id,
      status: "running",
    };
  }

  // --- 14. Sync mode: await terminal with timeout + auto-background. --
  const timeoutMs = args.timeout_ms ?? subSettings.default_timeout_ms;
  const autoBgArg = args.auto_background_after_ms;
  const autoBgMs: number | null =
    autoBgArg === null
      ? null
      : typeof autoBgArg === "number"
        ? autoBgArg
        : (subSettings.default_auto_background_ms ?? null);

  const timeout = new Promise<"timeout">((resolve) =>
    setTimeout(() => resolve("timeout"), timeoutMs),
  );
  let autoBgTimer: ReturnType<typeof setTimeout> | null = null;
  const autoBg: Promise<"auto_bg"> | null =
    autoBgMs !== null && autoBgMs > 0
      ? new Promise<"auto_bg">((resolve) => {
          autoBgTimer = setTimeout(() => resolve("auto_bg"), autoBgMs);
        })
      : null;
  const outcome = await Promise.race([
    terminalPromise.then((r) => r),
    timeout,
    ...(autoBg ? [autoBg] : []),
  ]);
  if (autoBgTimer) clearTimeout(autoBgTimer);
  if (outcome === "auto_bg") {
    const handle = internals.subagents.get(ids.subagent_id);
    if (handle && handle.meta.status === "running") {
      handle.meta.status = "backgrounded";
      handle.meta.last_event_at = new Date().toISOString();
    }
    internals.deps.emit({
      type: "subagent_backgrounded",
      subagent_id: ids.subagent_id,
      subagent_thread_id: ids.subagent_thread_id,
      reason: "auto_background_after_ms",
      auto_background_after_ms: autoBgMs,
    });
    return {
      subagent_id: ids.subagent_id,
      subagent_thread_id: ids.subagent_thread_id,
      status: "backgrounded" as const,
    };
  }
  if (outcome === "timeout") {
    try {
      factoryResult.runtime.abort();
    } catch {
      /* */
    }
    await markTerminalFn("aborted", "timeout");
    return {
      subagent_id: ids.subagent_id,
      subagent_thread_id: ids.subagent_thread_id,
      status: "aborted",
      halt_reason: "timeout",
    };
  }
  const result: {
    subagent_id: string;
    subagent_thread_id: string;
    status: "completed" | "failed" | "aborted";
    halt_reason?: string;
    summary?: string;
  } = {
    subagent_id: ids.subagent_id,
    subagent_thread_id: ids.subagent_thread_id,
    status: outcome.status,
  };
  if (outcome.halt_reason !== undefined) result.halt_reason = outcome.halt_reason;
  if (outcome.summary !== undefined) result.summary = outcome.summary;
  return result;
}

/**
 * S12-extended — enqueue a user-level follow-up message into a
 * running subagent's S09 queue. When `wait: true` blocks the parent
 * until the subagent's next `turn_end` (capped by `timeout_ms` or
 * `settings.subagent.send_message_wait_ms`).
 *
 * Errors: ESUBAGENT_NOT_FOUND (unknown id), ESUBAGENT_TERMINAL
 * (already terminal), ESUBAGENT_WAIT_TIMEOUT (wait timed out).
 */
export async function sendMessageToSubagent(
  runtime: AgentRuntime,
  args: {
    subagent_id: string;
    message: string;
    wait?: boolean;
    timeout_ms?: number;
  },
): Promise<{
  subagent_id: string;
  enqueued_item_id?: string;
  waited: boolean;
  timed_out: boolean;
}> {
  const internals = runtime._internals();
  // #19 — if the id lives in the completed-log, it's terminal. Surface
  // ESUBAGENT_TERMINAL (same as the in-map terminal check below) rather
  // than ESUBAGENT_NOT_FOUND so callers can distinguish "never existed"
  // from "too late to send".
  if (!internals.subagents.has(args.subagent_id) && internals.completedSubagents.has(args.subagent_id)) {
    const term = internals.completedSubagents.get(args.subagent_id)!;
    throw new Error(
      `ESUBAGENT_TERMINAL: subagent ${args.subagent_id} is "${term.meta.status}"; cannot send message`,
    );
  }
  const handle = internals.subagents.get(args.subagent_id);
  if (!handle) {
    throw new Error(`ESUBAGENT_NOT_FOUND: no subagent with id ${args.subagent_id}`);
  }
  if (
    handle.meta.status === "completed" ||
    handle.meta.status === "failed" ||
    handle.meta.status === "aborted"
  ) {
    throw new Error(
      `ESUBAGENT_TERMINAL: subagent ${args.subagent_id} is in terminal state "${handle.meta.status}"`,
    );
  }
  // Snapshot the subagent's follow_up queue BEFORE enqueue so we can find
  // the new item id for the response payload.
  const before = new Set(handle.runtime.queueSnapshot.follow_up.map((x) => x.id));
  try {
    handle.runtime.followUpMsg(args.message);
  } catch (e) {
    throw new Error(`ESUBAGENT_ENQUEUE_FAILED: ${(e as Error).message ?? "unknown"}`);
  }
  const after = handle.runtime.queueSnapshot.follow_up;
  const newItem = after.find((x) => !before.has(x.id));
  // Persist a subagent_message entry on the subagent's thread, direction
  // parent_to_sub, so lineage reconstructors can replay the message.
  const sessionStore = internals.deps.sessionStore;
  if (sessionStore) {
    try {
      sessionStore.appendEntry({
        thread_id: handle.meta.subagent_thread_id,
        parent_id: sessionStore.getLeaf(handle.meta.subagent_thread_id),
        kind: "subagent_message",
        payload: {
          subagent_id: handle.meta.subagent_id,
          parent_agent_id: internals.agentId,
          direction: "parent_to_sub",
          message: args.message,
          item_id: newItem?.id,
          sent_at: Date.now(),
        },
      });
    } catch {
      /* best-effort */
    }
  }
  internals.deps.emit({
    type: "subagent_message_sent",
    subagent_id: handle.meta.subagent_id,
    subagent_thread_id: handle.meta.subagent_thread_id,
    direction: "parent_to_sub",
    message: args.message,
    item_id: newItem?.id,
  });

  if (!args.wait) {
    const out: {
      subagent_id: string;
      enqueued_item_id?: string;
      waited: boolean;
      timed_out: boolean;
    } = {
      subagent_id: handle.meta.subagent_id,
      waited: false,
      timed_out: false,
    };
    if (newItem?.id) out.enqueued_item_id = newItem.id;
    return out;
  }
  // Wait path: block until next turn_end OR terminal OR timeout.
  const capMs = internals.deps.settings?.subagent?.send_message_wait_ms ?? 120_000;
  const timeoutMs = Math.min(args.timeout_ms ?? capMs, capMs);
  let timedOut = false;
  await new Promise<void>((resolve) => {
    let settled = false;
    const settle = () => {
      if (settled) return;
      settled = true;
      resolve();
    };
    handle.turnEndWaiters.push(settle);
    void handle.terminalPromise?.then(() => settle());
    setTimeout(() => {
      if (!settled) {
        timedOut = true;
        const idx = handle.turnEndWaiters.indexOf(settle);
        if (idx !== -1) handle.turnEndWaiters.splice(idx, 1);
        settle();
      }
    }, timeoutMs);
  });
  const out: {
    subagent_id: string;
    enqueued_item_id?: string;
    waited: boolean;
    timed_out: boolean;
  } = {
    subagent_id: handle.meta.subagent_id,
    waited: true,
    timed_out: timedOut,
  };
  if (newItem?.id) out.enqueued_item_id = newItem.id;
  return out;
}

/**
 * S12-extended — block until the subagent reaches a terminal state
 * or the timeout fires. Returns the final handle metadata.
 *
 * Errors: ESUBAGENT_NOT_FOUND, ESUBAGENT_WAIT_TIMEOUT.
 */
export async function waitSubagent(
  runtime: AgentRuntime,
  args: { subagent_id: string; timeout_ms?: number },
): Promise<{
  handle: SubagentHandle;
  status: SubagentStatus;
  halt_reason?: string;
}> {
  const internals = runtime._internals();
  // #19 — live handle first; fall back to completed-log so post-terminal
  // waits still return the final status instead of ESUBAGENT_NOT_FOUND.
  const handle =
    internals.subagents.get(args.subagent_id)
    ?? internals.completedSubagents.get(args.subagent_id);
  if (!handle) {
    throw new Error(`ESUBAGENT_NOT_FOUND: no subagent with id ${args.subagent_id}`);
  }
  if (
    handle.meta.status === "completed" ||
    handle.meta.status === "failed" ||
    handle.meta.status === "aborted"
  ) {
    const out: {
      handle: SubagentHandle;
      status: SubagentStatus;
      halt_reason?: string;
    } = {
      handle: { ...handle.meta },
      status: handle.meta.status,
    };
    if (handle.meta.halt_reason !== undefined) out.halt_reason = handle.meta.halt_reason;
    return out;
  }
  const timeoutMs = args.timeout_ms ?? 120_000;
  const timeout = new Promise<"timeout">((resolve) =>
    setTimeout(() => resolve("timeout"), timeoutMs),
  );
  const raceResult = await Promise.race([
    handle.terminalPromise?.then((r) => r) ?? new Promise(() => {}),
    timeout,
  ]);
  if (raceResult === "timeout") {
    throw new Error(
      `ESUBAGENT_WAIT_TIMEOUT: waitSubagent ${args.subagent_id} timed out after ${timeoutMs}ms`,
    );
  }
  const out: {
    handle: SubagentHandle;
    status: SubagentStatus;
    halt_reason?: string;
  } = {
    handle: { ...handle.meta },
    status: handle.meta.status,
  };
  if (handle.meta.halt_reason !== undefined) out.halt_reason = handle.meta.halt_reason;
  return out;
}

/**
 * S12-extended — return handles for spawned subagents.
 * Scope:
 *   - "direct" (default): just this runtime's `_subagents` map.
 *   - "lineage": walk SessionStore from self; reconstruct handles
 *     for descendants not currently live in memory.
 */
export function listSubagents(
  runtime: AgentRuntime,
  args?: { scope?: "direct" | "lineage" },
): SubagentHandle[] {
  const scope = args?.scope ?? "direct";
  const internals = runtime._internals();
  if (scope === "direct") {
    // #19 — live + completed-log union. Live handles are non-terminal;
    // completed-log carries terminal handles evicted from the live Map.
    const out: SubagentHandle[] = [];
    for (const h of internals.subagents.values()) out.push({ ...h.meta });
    for (const h of internals.completedSubagents.values()) out.push({ ...h.meta });
    return out.sort((a, b) =>
      a.started_at < b.started_at ? -1 : a.started_at > b.started_at ? 1 : 0,
    );
  }
  // Lineage: walk SessionStore from self.
  const sessionStore = internals.deps.sessionStore;
  if (!sessionStore) {
    return listSubagents(runtime, { scope: "direct" });
  }
  const lineageIds = sessionStore.walkAgentLineage(internals.agentId);
  const descendants = lineageIds.slice(1);
  if (descendants.length === 0) return [];

  const byId = new Map<string, SubagentHandle>();
  for (const h of internals.subagents.values()) {
    byId.set(h.meta.subagent_id, { ...h.meta });
  }
  // #19 — terminal handles live in completed-log now; seed lineage from
  // there too so we skip re-reconstruction via SessionStore.
  for (const h of internals.completedSubagents.values()) {
    if (!byId.has(h.meta.subagent_id)) byId.set(h.meta.subagent_id, { ...h.meta });
  }
  const threadsToScan = new Set<string>();
  threadsToScan.add(internals.activeThreadId);
  for (const h of internals.subagents.values()) {
    threadsToScan.add(h.meta.subagent_thread_id);
  }
  for (const h of internals.completedSubagents.values()) {
    threadsToScan.add(h.meta.subagent_thread_id);
  }
  const needed = new Set(descendants.filter((id) => !byId.has(id)));
  if (needed.size > 0) {
    for (const tid of threadsToScan) {
      if (needed.size === 0) break;
      const entries = sessionStore.entries(tid);
      for (const e of entries) {
        const payload = e.payload as Record<string, unknown>;
        if (e.kind === "subagent_spawn") {
          const sid = typeof payload.subagent_id === "string" ? payload.subagent_id : null;
          if (sid && needed.has(sid)) {
            const stid = typeof payload.subagent_thread_id === "string" ? payload.subagent_thread_id : "";
            const pa = typeof payload.parent_agent_id === "string" ? payload.parent_agent_id : "";
            const em = typeof payload.execution_mode === "string" ? payload.execution_mode : "sync";
            byId.set(sid, {
              subagent_id: sid,
              subagent_thread_id: stid,
              agent_role: "subagent",
              parent_agent_id: pa,
              parent_thread_id: tid,
              execution_mode: em as SubagentExecutionMode,
              status: "running",
              started_at: new Date(e.created_at ?? Date.now()).toISOString(),
              metadata: (payload.metadata as Record<string, unknown> | undefined) ?? {},
              needs_resume: true,
            });
            threadsToScan.add(stid);
            needed.delete(sid);
          }
        }
      }
    }
    // Second pass: scan for terminal entries to update status.
    for (const tid of threadsToScan) {
      const entries = sessionStore.entries(tid);
      for (const e of entries) {
        if (e.kind !== "subagent_end" && e.kind !== "subagent_aborted") continue;
        const payload = e.payload as Record<string, unknown>;
        const sid = typeof payload.subagent_id === "string" ? payload.subagent_id : null;
        if (!sid) continue;
        const existing = byId.get(sid);
        if (!existing) continue;
        if (e.kind === "subagent_aborted") {
          existing.status = "aborted";
        } else {
          const statusStr = typeof payload.status === "string" ? payload.status : "completed";
          existing.status = statusStr as SubagentStatus;
        }
        if (typeof payload.halt_reason === "string") existing.halt_reason = payload.halt_reason;
        if (typeof payload.summary === "string") existing.summary = payload.summary;
        existing.needs_resume = false;
      }
    }
  }
  return descendants
    .map((id) => byId.get(id))
    .filter((h): h is SubagentHandle => h !== undefined)
    .sort((a, b) =>
      a.started_at < b.started_at ? -1 : a.started_at > b.started_at ? 1 : 0,
    );
}

/**
 * S12-extended + S12b — drop a terminal subagent handle from
 * `_subagents`. Non-terminal subagents are rejected with
 * ESUBAGENT_NON_TERMINAL. `remove_worktree: true` shells
 * `git worktree remove --force` when the handle was spawned
 * under execution_mode: "worktree".
 */
export async function pruneSubagent(
  runtime: AgentRuntime,
  args: { subagent_id: string; remove_worktree?: boolean },
): Promise<{ subagent_id: string; pruned: boolean; worktree_removed?: boolean }> {
  const internals = runtime._internals();
  // #19 — terminal handles now live in `completedSubagents`, not the
  // live Map. Look there first; fall back to the live Map so a caller
  // that pre-dates eviction still gets the old ESUBAGENT_NON_TERMINAL
  // error path for a live handle.
  const completedHandle = internals.completedSubagents.get(args.subagent_id);
  const liveHandle = completedHandle ? undefined : internals.subagents.get(args.subagent_id);
  const handle = completedHandle ?? liveHandle;
  if (!handle) {
    throw new Error(`ESUBAGENT_NOT_FOUND: no subagent with id ${args.subagent_id}`);
  }
  if (
    handle.meta.status !== "completed" &&
    handle.meta.status !== "failed" &&
    handle.meta.status !== "aborted"
  ) {
    throw new Error(
      `ESUBAGENT_NON_TERMINAL: subagent ${args.subagent_id} is "${handle.meta.status}"; abort before pruning`,
    );
  }
  let worktreeRemoved = false;
  if (args.remove_worktree === true && handle.meta.worktree_path) {
    const wt = await import("./worktree.js");
    try {
      await wt.removeWorktree(runtime.cwd, handle.meta.worktree_path);
      worktreeRemoved = true;
    } catch (e) {
      if (e instanceof wt.WorktreeError) {
        throw new Error(`${e.code}: ${e.message}`);
      }
      throw e;
    }
  }
  // #19 — drop from whichever Map hosts the handle.
  if (completedHandle) {
    runtime._internalsMut().dropCompleted(args.subagent_id);
  } else {
    runtime._internalsMut().dropSubagent(args.subagent_id);
  }
  internals.deps.emit({
    type: "subagent_pruned",
    subagent_id: handle.meta.subagent_id,
    subagent_thread_id: handle.meta.subagent_thread_id,
    status: handle.meta.status,
    ...(worktreeRemoved ? { worktree_removed: true } : {}),
  });
  const out: { subagent_id: string; pruned: boolean; worktree_removed?: boolean } = {
    subagent_id: args.subagent_id,
    pruned: true,
  };
  if (worktreeRemoved) out.worktree_removed = true;
  return out;
}
