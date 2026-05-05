import type { NodeFn } from "@oni.bot/core";
import { getStreamWriter, getConfig as getRuntimeConfig } from "@oni.bot/core";
import { toolMessage } from "@oni.bot/core/messages";
import type { CodingAgentState } from "../state.js";
import type { ToolHost } from "../tool-host.js";
import type { CoreToolResult } from "../tool-host.js";
import type { SessionStore } from "../session-store.js";
import type { makeTimer } from "../timing.js";
import type { LoopDetector } from "../loop-detector.js";
import type { RollbackLedger } from "../rollback-ledger.js";
import type { BashController } from "../tools/bash.js";
import type { ToolResultClass, EvaluationContext, PermissionDecision } from "../types.js";
import type { PermissionManager } from "../permissions/manager.js";
import type { HooksEngine, HookPayload } from "../hooks/index.js";
import { classifyException, normalizeClass } from "../tool-classification.js";
import { randomUUID } from "node:crypto";
import type { StorageHealth } from "../http/storage-health.js";

export type ToolExecutorDeps = {
  toolHost: ToolHost;
  signal?: AbortSignal;
  /** Optional — when provided, each tool result persists as a session entry. */
  sessionStore?: SessionStore;
  /** Static thread-id for single-session callers (tests; CLI one-shot). */
  threadId?: string;
  /**
   * Read the active thread-id. Called per-invocation so RPC session switches
   * (via `AgentRuntime.setThreadId`) take effect without rebuilding the
   * graph — otherwise persistence lags behind execution after a switch.
   * Takes precedence over `threadId` when both are set; falls back to
   * `getConfig().threadId` when neither is supplied.
   */
  getThreadId?: () => string | undefined;
  /** Optional per-turn timer (Item #8). Phase name: `tool:<name>`. */
  timer?: ReturnType<typeof makeTimer>;
  /**
   * S01 — optional divergence detector. When present, the executor hashes
   * the pending tool call before dispatching; a repeated hash halts the
   * turn instead of executing (halt_reason="loop_detected"). Read-only
   * tools are exempt via the detector's internal exemption list.
   */
  loopDetector?: LoopDetector;
  /**
   * S02 — rollback ledger. When present together with
   * `settings.edit.auto_rollback_on_test_fail` + `settings.edit.test_command`,
   * a successful `edit_file` triggers a verification run; non-zero exit
   * replays the ledger for the current (agent_id, turn_count).
   */
  rollbackLedger?: RollbackLedger;
  /**
   * S02 — reused for executing `settings.edit.test_command` (reuses the
   * session's single BashController so we don't spawn parallel process
   * trees). Required for auto-rollback to function; absent =
   * auto-rollback skipped with a warning.
   */
  bashController?: BashController;
  /**
   * S02 — fallback cwd for `test_command` exec when `settings.edit.test_cwd`
   * is null. Typically `runtime.cwd`.
   */
  defaultCwd?: string;
  /**
   * S05 — permission manager. When present, every tool dispatch is gated
   * through `evaluate` before the handler runs. `deny` short-circuits to
   * `policy_blocked`; `prompt` awaits `awaitPrompt` via the provided
   * runtime-like prompt dep. When absent (legacy tests), all dispatches
   * proceed unchanged.
   */
  permissionManager?: PermissionManager;
  /**
   * S05 — prompt-suspension dep. Typically `runtime.awaitPrompt.bind(runtime)`.
   * Invoked only when evaluate returns `prompt`. Fails closed to deny on
   * timeout (enforced by the impl itself).
   */
  awaitPrompt?: (
    promptId: string,
    ctx: EvaluationContext,
    timeoutMs: number,
  ) => Promise<PermissionDecision>;
  /**
   * S05 — DIRECT event emitter for permission events. Required because
   * `writer.emit` (getStreamWriter) buffers events until the node returns;
   * since the permission prompt path blocks the node on a promise, any
   * prompt event emitted via the writer would only reach the runtime AFTER
   * the user's decision — defeating the interactive flow. This callback
   * publishes events to the runtime's event stream synchronously.
   */
  emitDirect?: (event: string, payload: Record<string, unknown>) => void;
  /**
   * S06 — hooks dispatcher. When present, the tool-executor calls:
   *   - PreToolUse AFTER permission allow, BEFORE handler dispatch. Veto
   *     short-circuits to `class:"policy_blocked"` + `error_code:"EHOOK_BLOCK"`.
   *   - PostToolUse after a successful handler result (observation only).
   *   - PostToolUseFailure after a failed handler result or thrown
   *     exception (observation only).
   */
  hooksEngine?: HooksEngine;
  /**
   * S09 — intra-turn checkpoint callback. Called AFTER the tool result
   * lands in state (or AFTER auto-rollback has resolved). Runtime supplier
   * applies `every_n_tool_results` gating + state_hash + SessionEntry write
   * + `checkpoint_written` emit. Absent = no checkpoints (legacy).
   */
  emitCheckpoint?: (info: {
    turn_index: number;
    agent_id: string;
    last_tool_call_id: string | null;
    messages_length: number;
    state_subset: {
      turn_count: number;
      compact_escalation_level: number;
      skill_depth: number;
      halt_reason: string | null;
      aborted: boolean;
    };
  }) => void;
  /** Optional observability sink for best-effort SessionStore write failures. */
  storageHealth?: StorageHealth;
};

// S05 — write a permission_decision session entry (best-effort).
function writePermissionAudit(
  deps: ToolExecutorDeps,
  state: CodingAgentState,
  ctx: EvaluationContext,
  decision: PermissionDecision,
  effect: "allow" | "deny",
): void {
  if (!deps.sessionStore) return;
  const threadId = deps.getThreadId?.() ?? deps.threadId;
  if (!threadId) return;
  try {
    deps.sessionStore.appendEntry({
      thread_id: threadId,
      parent_id: deps.sessionStore.getLeaf(threadId),
      kind: "permission_decision",
      payload: {
        agent_id: state.agent_id,
        agent_role: state.agent_role,
        thread_id: threadId,
        tool: ctx.tool,
        args_summary: summarizeArgs(ctx.args),
        effect,
        reason: decision.reason,
        ...(decision.matched_rule ? { matched_rule: decision.matched_rule } : {}),
        ...(decision.source ? { source: decision.source } : {}),
        ...(decision.sensitive_hits ? { sensitive_hits: decision.sensitive_hits } : {}),
      },
    });
    deps.storageHealth?.record_recovery("session_store.permission_audit", {
      session_id: threadId,
      agent_id: state.agent_id,
    });
  } catch (err) {
    deps.storageHealth?.record_failure(
      "session_store.permission_audit",
      err as Error,
      { session_id: threadId, agent_id: state.agent_id },
    );
    /* best-effort */
  }
}

// S05 — compact args preview for permission events (no large payloads).
function summarizeArgs(args: unknown): Record<string, unknown> {
  if (typeof args !== "object" || args === null) return {};
  const a = args as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const k of ["path", "file_path", "file", "target", "cwd"]) {
    if (typeof a[k] === "string") out[k] = a[k];
  }
  if (typeof a.command === "string") {
    const cmd = a.command as string;
    out.cmd_preview = cmd.length > 200 ? cmd.slice(0, 200) + "..." : cmd;
  }
  return out;
}

function safeRuntimeThreadId(): string | undefined {
  try {
    return getRuntimeConfig()?.threadId;
  } catch {
    return undefined;
  }
}

function truncate(s: string | undefined, n = 200): string {
  if (!s) return "";
  return s.length > n ? s.slice(0, n) + "..." : s;
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    const onAbort = () => {
      clearTimeout(t);
      resolve();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Pop pending_tools[0], dispatch it via the ToolHost's handler map, and
 * append a toolMessage with the result. Emits tool_start/tool_end structured
 * events on the stream writer.
 *
 * S02: the invocation path is wrapped by a classified retry loop — handler
 * returns with `class:"transient"` are retried up to N times with
 * exponential backoff; handler throws are classified (unrecoverable if the
 * message matches a configured pattern, else recoverable). Successful
 * `edit_file` calls additionally trigger the auto-rollback test when the
 * settings toggles are active.
 */
export function makeToolExecutorNode(deps: ToolExecutorDeps): NodeFn<CodingAgentState> {
  return async (state) => {
    const [head, ...rest] = state.pending_tools;
    if (!head) return {};

    // S01 — divergence check runs BEFORE dispatch so a repeated destructive
    // tool is never executed. Read-only tools are exempt inside the detector.
    if (deps.loopDetector) {
      const obs = deps.loopDetector.observe(head.name, head.args);
      if (obs.repeated) {
        return {
          halt_reason: "loop_detected",
          halt_detail: { tool: head.name, hash: obs.hash },
          aborted: true,
          pending_tools: [],
        };
      }
    }

    const stopTimer = deps.timer?.start(`tool:${head.name}`);
    const writer = getStreamWriter();
    const handler = deps.toolHost.getHandler(head.name);

    // --------------------------------------------------------------- S05 gate
    // Permission check BEFORE tool_start emit so a denied tool produces zero
    // tool_start / tool_end events — only permission_* events + the short-
    // circuit ToolResult. Audit writes happen here too.
    if (deps.permissionManager) {
      const settings = state.settings;
      const evalCtx: EvaluationContext = {
        agent_id: state.agent_id,
        agent_role: state.agent_role,
        parent_agent_id: state.parent_agent_id,
        cwd: deps.defaultCwd ?? process.cwd(),
        tool: head.name,
        args: head.args,
        ...(deps.getThreadId?.() ? { thread_id: deps.getThreadId!()! } : {}),
      };
      let decision = await deps.permissionManager.evaluate(head.name, head.args, evalCtx);

      if (decision.effect === "prompt") {
        const promptId = randomUUID();
        // Direct emit so the event reaches the runtime BEFORE we await.
        // (writer.emit buffers inside Pregel until node returns — see NOTES.)
        (deps.emitDirect ?? ((e, p) => writer?.emit?.(e, p)))("permission_prompt", {
          prompt_id: promptId,
          agent_id: state.agent_id,
          agent_role: state.agent_role,
          tool: head.name,
          args_summary: summarizeArgs(head.args),
          cwd: evalCtx.cwd,
          ...(decision.sensitive_hits ? { sensitive_hits: decision.sensitive_hits } : {}),
        });
        const timeoutMs = settings.permissions?.prompt_timeout_ms ?? 60000;
        let resolved: PermissionDecision;
        if (deps.awaitPrompt) {
          resolved = await deps.awaitPrompt(promptId, evalCtx, timeoutMs);
        } else {
          // No prompt transport → fail closed.
          resolved = {
            effect: "deny",
            reason: "no_prompt_transport",
            source: "prompt",
          };
        }
        // always_allow: persist a sticky local rule before treating as allow.
        if (
          resolved.effect === "allow" &&
          (resolved.reason === "always_allow" || resolved.reason?.startsWith("always_allow"))
        ) {
          try {
            const stickyRule: { tool: string; effect: "allow"; sticky: true; reason: string; path?: string; args_match?: Record<string, string> } = {
              tool: head.name,
              effect: "allow",
              sticky: true,
              reason: "user_always_allow",
            };
            // Pin the allow to the path argument when present so sticky rules
            // don't accidentally whitelist every call to the tool.
            const p =
              typeof head.args === "object" && head.args !== null
                ? (head.args as Record<string, unknown>).path ??
                  (head.args as Record<string, unknown>).file_path ??
                  (head.args as Record<string, unknown>).file
                : undefined;
            if (typeof p === "string") stickyRule.path = p;
            await deps.permissionManager.addRule(stickyRule, "local");
          } catch {
            /* best-effort */
          }
        }
        decision = resolved;
      }

      // Audit settings live in state.settings — re-read after potential prompt.
      const auditMode = settings.permissions?.audit ?? "deny_only";
      const directEmit = deps.emitDirect ?? ((e: string, p: Record<string, unknown>) => writer?.emit?.(e, p));
      if (decision.effect === "deny") {
        directEmit("permission_denied", {
          agent_id: state.agent_id,
          tool: head.name,
          reason: decision.reason,
          ...(decision.matched_rule ? { matched_rule: decision.matched_rule } : {}),
          ...(decision.source ? { source: decision.source } : {}),
        });
        if (auditMode !== "off") {
          writePermissionAudit(deps, state, evalCtx, decision, "deny");
        }
        stopTimer?.();
        return {
          messages: [
            toolMessage(
              JSON.stringify({ error: decision.reason, error_code: "EPOLICY" }),
              head.id,
            ),
          ],
          pending_tools: rest,
        };
      }
      // Allow path (or allow-after-prompt).
      if (auditMode === "all") {
        directEmit("permission_granted", {
          agent_id: state.agent_id,
          tool: head.name,
          reason: decision.reason,
          ...(decision.matched_rule ? { matched_rule: decision.matched_rule } : {}),
          ...(decision.source ? { source: decision.source } : {}),
        });
        writePermissionAudit(deps, state, evalCtx, decision, "allow");
      }
    }

    // ---------------------------------------------------------- S06 PreToolUse
    // Runs AFTER permission allow, BEFORE tool_start emit. A veto produces
    // zero tool_start/tool_end — consistent with the permission-denied path.
    // Observation: hook events (hook_started/finished/blocked/error) are
    // emitted by the engine via emitDirect, so the runtime sees them
    // synchronously (S05 lesson carried forward).
    const buildHookPayload = (
      event: HookPayload["event"],
      extra: Record<string, unknown> = {},
    ): HookPayload => ({
      event,
      agent_id: state.agent_id,
      agent_role: state.agent_role,
      parent_agent_id: state.parent_agent_id,
      session_id: deps.getThreadId?.() ?? deps.threadId ?? "",
      turn_index: state.turn_count,
      cwd: deps.defaultCwd ?? process.cwd(),
      timestamp: Date.now(),
      ...extra,
    });

    if (deps.hooksEngine) {
      const prePayload = buildHookPayload("PreToolUse", {
        tool: head.name,
        args: head.args,
      });
      const pre = await deps.hooksEngine.run("PreToolUse", prePayload);
      if (!pre.allowed) {
        const reason = pre.blockers[0]?.reason ?? "blocked_by_hook";
        stopTimer?.();
        return {
          messages: [
            toolMessage(
              JSON.stringify({ error: reason, error_code: "EHOOK_BLOCK" }),
              head.id,
            ),
          ],
          pending_tools: rest,
        };
      }
    }

    writer?.emit?.("tool_start", { id: head.id, name: head.name, args: head.args });

    // ---------------------------------------------------------- invoke + retry --
    const settings = state.settings;
    const maxAttempts = 1 + (settings.tools?.transient_retries ?? 0);
    const patterns = settings.tools?.unrecoverable_error_patterns ?? [];
    let finalResult: CoreToolResult;
    let finalClass: ToolResultClass;
    let handlerThrown = false;

    if (!handler) {
      finalResult = {
        tool_name: head.name,
        success: false,
        output: "",
        error: `tool not found: ${head.name}`,
      };
      finalClass = "recoverable";
    } else {
      let result: CoreToolResult = {
        tool_name: head.name,
        success: false,
        output: "",
        error: "unknown",
      };
      let cls: ToolResultClass = "recoverable";
      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        if (deps.signal?.aborted) {
          result = { tool_name: head.name, success: false, output: "", error: "aborted" };
          cls = "recoverable";
          break;
        }
        try {
          const out = (await handler(head.args, state as unknown as Record<string, unknown>)) as CoreToolResult;
          result = out;
          cls = normalizeClass(out);
        } catch (e) {
          handlerThrown = true;
          const msg = (e as Error).message ?? String(e);
          result = {
            tool_name: head.name,
            success: false,
            output: "",
            error: msg,
          };
          cls = classifyException(e, patterns);
        }
        if (cls !== "transient" || attempt === maxAttempts) break;
        // Emit retry event and back off.
        writer?.emit?.("tool_retry", {
          tool: head.name,
          attempt,
          reason: truncate(result.error),
          agent_id: state.agent_id,
        });
        await sleep(100 * Math.pow(2, attempt - 1), deps.signal);
      }
      finalResult = result;
      finalClass = cls;
    }

    // ----------------------------------------------------- auto-rollback hook --
    // Only fires on SUCCESSFUL edit_file when the settings toggle is on and a
    // test_command is configured. Reuses the session's existing BashController.
    let rollbackOverride: { tool: string; error: string; files: string[] } | null = null;
    if (
      head.name === "edit_file" &&
      finalResult.success === true &&
      finalClass === "ok" &&
      settings.edit?.auto_rollback_on_test_fail === true &&
      typeof settings.edit.test_command === "string" &&
      settings.edit.test_command.length > 0 &&
      deps.rollbackLedger &&
      deps.bashController
    ) {
      const testCmd = settings.edit.test_command;
      const timeout = settings.edit.test_timeout_ms ?? 60000;
      const desiredCwd = settings.edit.test_cwd ?? deps.defaultCwd;
      // S04 — use the per-call `cwd` arg instead of the S02 swap-and-restore
      // pattern. The swap was safe only when the executor was synchronous;
      // S04 adds concurrent background bash exec, so per-call cwd is the
      // correct contract.
      let testRes: CoreToolResult;
      try {
        const execArgs: Parameters<typeof deps.bashController.exec>[0] = {
          command: testCmd,
          timeout_ms: timeout,
        };
        if (typeof desiredCwd === "string" && desiredCwd.length > 0) {
          execArgs.cwd = desiredCwd;
        }
        testRes = await deps.bashController.exec(execArgs);
      } catch (e) {
        testRes = {
          tool_name: "bash",
          success: false,
          output: "",
          error: (e as Error).message ?? String(e),
        };
      }

      // Fail-closed: spawn error / timeout / non-zero exit all trigger rollback.
      if (!testRes.success) {
        // Replay the ledger for (agent_id, turn_count).
        const entries = deps.rollbackLedger.entriesFor(state.agent_id, state.turn_count);
        const restored = await deps.rollbackLedger.replay(state.agent_id, state.turn_count);
        const overCap = entries.filter((e) => e.over_cap);
        for (const path of restored) {
          writer?.emit?.("tool_rolled_back", {
            tool: "edit_file",
            path,
            agent_id: state.agent_id,
            reason: "test_command_failed",
          });
        }
        for (const e of overCap) {
          writer?.emit?.("tool_rolled_back", {
            tool: e.tool,
            path: e.path,
            agent_id: state.agent_id,
            reason: "test_command_failed",
            over_cap: true,
          });
        }
        // Persist a rollback SessionStore entry.
        if (deps.sessionStore) {
          const threadId = deps.getThreadId?.() ?? deps.threadId ?? safeRuntimeThreadId();
          if (threadId) {
            try {
              deps.sessionStore.appendEntry({
                thread_id: threadId,
                parent_id: deps.sessionStore.getLeaf(threadId),
                kind: "rollback",
                payload: {
                  agent_id: state.agent_id,
                  turn_index: state.turn_count,
                  reason: "test_command_failed",
                  files: restored,
                  ledger_size: entries.length,
                  test_error: truncate(testRes.error ?? "non-zero exit"),
                },
              });
              deps.storageHealth?.record_recovery("session_store.rollback", {
                session_id: threadId,
                agent_id: state.agent_id,
              });
            } catch (err) {
              deps.storageHealth?.record_failure(
                "session_store.rollback",
                err as Error,
                { session_id: threadId, agent_id: state.agent_id },
              );
              /* best-effort */
            }
          }
        }
        // Consume the entries — rollback is terminal.
        deps.rollbackLedger.clear(state.agent_id, state.turn_count);

        // Override the result to halt the turn with unrecoverable class.
        rollbackOverride = {
          tool: head.name,
          error:
            `edit rolled back: test_command "${truncate(testCmd, 80)}" failed` +
            (testRes.error ? ` (${truncate(testRes.error, 80)})` : ""),
          files: restored,
        };
        finalClass = "unrecoverable";
      }
    }

    // ------------------------------------------------------------- emit + store --
    const resultContent = rollbackOverride
      ? JSON.stringify({ error: rollbackOverride.error, rolled_back: rollbackOverride.files })
      : finalResult.success
        ? finalResult.output
        : JSON.stringify({ error: finalResult.error ?? "tool error" });
    const isError = rollbackOverride !== null || finalResult.success !== true;

    writer?.emit?.("tool_end", {
      id: head.id,
      name: head.name,
      is_error: isError,
      result: resultContent,
      class: finalClass,
    });

    if (deps.sessionStore) {
      const threadId = deps.getThreadId?.() ?? deps.threadId ?? safeRuntimeThreadId();
      if (threadId) {
        try {
          deps.sessionStore.appendEntry({
            thread_id: threadId,
            parent_id: deps.sessionStore.getLeaf(threadId),
            kind: "message",
            payload: {
              role: "tool",
              content: resultContent,
              tool_call_id: head.id,
              tool_name: head.name,
              is_error: isError,
              class: finalClass,
            },
          });
          deps.storageHealth?.record_recovery("session_store.tool_result", {
            session_id: threadId,
            agent_id: state.agent_id,
          });
        } catch (err) {
          deps.storageHealth?.record_failure(
            "session_store.tool_result",
            err as Error,
            { session_id: threadId, agent_id: state.agent_id },
          );
          /* best-effort */
        }
      }
    }

    stopTimer?.();

    // ----------------------------------------------------- S09 checkpoint --
    // After the tool result is persisted (message entry above) and before
    // any S06 post-hooks / unrecoverable halt routing. The runtime-supplied
    // callback computes state_hash + writes a `checkpoint` SessionEntry +
    // emits `checkpoint_written` (honors `every_n_tool_results`).
    deps.emitCheckpoint?.({
      turn_index: state.turn_count,
      agent_id: state.agent_id,
      last_tool_call_id: head.id,
      messages_length: state.messages.length + 1,
      state_subset: {
        turn_count: state.turn_count,
        compact_escalation_level: state.compact_escalation_level,
        skill_depth: state.skill_depth,
        halt_reason: state.halt_reason,
        aborted: state.aborted,
      },
    });

    // ------------------------------------------------------ S06 PostToolUse
    // Fires AFTER the tool ran (successfully or not). Observational — any
    // `block: true` response is logged but IGNORED (the tool has already
    // produced its result; reversing it here would confuse the model).
    if (deps.hooksEngine) {
      const event: HookPayload["event"] = isError ? "PostToolUseFailure" : "PostToolUse";
      const postPayload = buildHookPayload(event, {
        tool: head.name,
        args: head.args,
        result: resultContent,
        class: finalClass,
        is_error: isError,
      });
      try {
        await deps.hooksEngine.run(event, postPayload);
      } catch {
        /* best-effort — engine surfaces errors via hook_error events */
      }
    }

    // S02 — unrecoverable classification halts the turn. Routes through
    // loop_halt via `routeAfterToolExecutor` (set in graph.ts).
    if (finalClass === "unrecoverable") {
      void handlerThrown;
      return {
        halt_reason: "unrecoverable_error",
        halt_detail: {
          tool: head.name,
          error: rollbackOverride?.error ?? finalResult.error ?? "unrecoverable tool error",
          class: "unrecoverable",
          ...(rollbackOverride ? { rolled_back: rollbackOverride.files } : {}),
        },
        aborted: true,
        pending_tools: [],
        messages: [toolMessage(resultContent, head.id)],
      };
    }

    // S03 — tools may contribute partial state via `state_delta` (e.g.
    // `read_file` writes into `file_freshness`). Merge at the node boundary
    // so the channel reducers see it. Only applied when the tool actually
    // produced one and the class is not unrecoverable (which halts above).
    const stateDelta = finalResult.state_delta;
    return {
      messages: [toolMessage(resultContent, head.id)],
      pending_tools: rest,
      ...(stateDelta ?? {}),
    };
  };
}
