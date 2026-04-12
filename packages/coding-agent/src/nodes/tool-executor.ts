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
import type { ToolResultClass } from "../types.js";
import { classifyException, normalizeClass } from "../tool-classification.js";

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
};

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
            } catch {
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
        } catch {
          /* best-effort */
        }
      }
    }

    stopTimer?.();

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
