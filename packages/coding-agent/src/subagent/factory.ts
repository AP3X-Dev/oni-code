/**
 * S12-minimal — production subagent factory. Constructs a full child
 * AgentRuntime bound to its own ToolHost, PermissionManager (forked),
 * HooksEngine (forked), and compiled graph. Shared with the parent:
 * SessionStore (so lineage persists), DispatchDriver (for provider
 * multiplexing), and the LoopDetector pool (each child gets its own
 * instance — created fresh here).
 *
 * main.ts wires an instance via `createSubagentFactory` and passes it to
 * `AgentRuntime` as `deps.subagentFactory`. Test harnesses can bypass
 * this module entirely (see `test/subagent/integration-n2.test.ts`).
 */

import { join } from "node:path";
import { ToolHost } from "../tool-host.js";
import { registerBuiltinTools } from "../tools/index.js";
import { compileCodingAgentGraph } from "../graph.js";
import { AgentRuntime, type CompiledGraphLike } from "../runtime.js";
import { createRollbackLedger } from "../rollback-ledger.js";
import { createLoopDetector } from "../loop-detector.js";
import { DeferredToolRegistry } from "../tools/deferred-registry.js";
import type {
  SubagentSpawnRequest,
  SubagentFactoryResult,
} from "./spawn.js";
import type { PermissionManager } from "../permissions/manager.js";
import type { HooksEngine } from "../hooks/index.js";
import type { SessionStore } from "../session-store.js";
import type { LLMStreamDriver } from "../llm-driver.js";
import type { McpBridge, McpBridgeView, McpPermissionCheck } from "../mcp/bridge.js";

export type SubagentFactoryDeps = {
  cwd: string;
  configRoot: string;
  dbPath: string;
  parentToolHost: ToolHost;
  parentPermissionManager: PermissionManager;
  parentHooksEngine: HooksEngine;
  driver: LLMStreamDriver;
  dispatchDriver?: { getDriver(m: string): LLMStreamDriver };
  sessionStore: SessionStore;
  /**
   * Slice E — parent's MCP bridge. When provided, each subagent gets
   * its own `DeferredToolRegistry` populated via `bridge.view()` so it
   * can invoke the parent's MCP tools against the shared subprocesses.
   * Omit for subagents that should have no MCP access.
   */
  parentMcpBridge?: McpBridge;
  /**
   * Optional permission gate evaluated for every subagent MCP tool
   * call before it's forwarded to the parent's client. Denied calls
   * surface `EMCP_PERMISSION_DENIED` without touching the parent.
   * Typically wraps the parent `PermissionManager` with
   * `op: "mcp_call"` + per-server rules.
   */
  childMcpPermissionCheck?: McpPermissionCheck;
};

export function createSubagentFactory(
  deps: SubagentFactoryDeps,
): (req: SubagentSpawnRequest) => Promise<SubagentFactoryResult> {
  return async (req) => {
    // S12b — worktree execution_mode overrides the child's cwd; all file-
    // touching tools see the worktree path instead of the parent repo root.
    const childCwd = req.cwd_override ?? deps.cwd;
    // --- child ToolHost scoped to allowlist -------------------------------
    const childHost = new ToolHost();
    const childRollback = createRollbackLedger({});
    registerBuiltinTools(childHost, {
      cwd: childCwd,
      rollbackLedger: childRollback,
    });
    const allow = new Set(req.tool_allowlist);
    for (const name of childHost.list()) {
      if (!allow.has(name)) childHost.unregister(name);
    }

    // --- forked PermissionManager -----------------------------------------
    const childPm = deps.parentPermissionManager.fork({
      settings: req.settings,
      mode_override: req.permission_mode,
      rules_patch: req.permission_rules_patch,
    });

    // --- forked HooksEngine -----------------------------------------------
    const childHooks = deps.parentHooksEngine.fork({
      inherit: req.settings.subagent?.inherit_hooks !== false,
    });

    // --- child loop detector ----------------------------------------------
    const childLoopDetector = createLoopDetector({
      windowSize: req.settings.loop.dedup_window,
      repeatThreshold: 3,
      readOnlyTools: new Set(req.settings.loop.read_only_tools),
    });

    // --- Slice E: MCP view on parent bridge (shared subprocesses) ---------
    let childMcpBridge: McpBridgeView | undefined;
    let childDeferredTools: DeferredToolRegistry | undefined;
    if (deps.parentMcpBridge) {
      childDeferredTools = new DeferredToolRegistry();
      const viewOpts: {
        childDeferred: DeferredToolRegistry;
        permissionCheck?: McpPermissionCheck;
      } = { childDeferred: childDeferredTools };
      if (deps.childMcpPermissionCheck) viewOpts.permissionCheck = deps.childMcpPermissionCheck;
      childMcpBridge = deps.parentMcpBridge.view(viewOpts);
    }

    // --- compiled graph ---------------------------------------------------
    const { compiled, checkpointer } = await compileCodingAgentGraph({
      toolHost: childHost,
      driver: deps.driver,
      cwd: childCwd,
      configRoot: deps.configRoot,
      modelName: req.model ?? "mock",
      thinkingLevel: "off",
      sessionStore: deps.sessionStore,
      threadId: req.subagent_thread_id,
      dbPath: join(deps.configRoot, `subagent-${req.subagent_id}.db`),
      permissionManager: childPm,
      hooksEngine: childHooks,
      loopDetector: childLoopDetector,
      rollbackLedger: childRollback,
      emitDirect: (event, payload) =>
        req.parentEmit({ type: event, ...(payload as Record<string, unknown>) }),
      ...(deps.dispatchDriver ? { dispatchDriver: deps.dispatchDriver } : {}),
    });

    // --- child runtime ----------------------------------------------------
    const childRuntime = new AgentRuntime({
      compiled: compiled as unknown as CompiledGraphLike,
      threadId: req.subagent_thread_id,
      emit: req.parentEmit,
      settings: req.settings,
      skills: [],
      sessionStore: deps.sessionStore,
      checkpointer,
      cwd: childCwd,
      permissionManager: childPm,
      rollbackLedger: childRollback,
      toolHost: childHost,
      hooksEngine: childHooks,
      loopDetector: childLoopDetector,
      agentIdProvider: () => req.subagent_id,
      agentRole: req.agent_role,
      parentAgentId: req.parent_agent_id,
      ...(childMcpBridge ? { mcpBridge: childMcpBridge } : {}),
      ...(childDeferredTools ? { deferredTools: childDeferredTools } : {}),
    });

    // --- runPromise: resolve on turn_end / halt / abort -------------------
    type Outcome = {
      status: "completed" | "failed" | "aborted";
      halt_reason?: string;
      summary?: string;
    };
    let runResolve: (r: Outcome) => void = () => {};
    const runPromise = new Promise<Outcome>((resolve) => {
      runResolve = resolve;
    });

    (async () => {
      try {
        await childRuntime.prompt({ text: req.prompt });
        // Extract a summary from the subagent's final message if available.
        // In S12-minimal we produce a default summary; richer extraction
        // (scan last assistant message) is an S12-extended refinement.
        runResolve({
          status: "completed",
          summary: `subagent ${req.subagent_id} completed`,
        });
      } catch (e) {
        runResolve({
          status: "failed",
          halt_reason: (e as Error).message ?? "child_error",
        });
      }
    })();

    return {
      runtime: childRuntime,
      cleanup: async () => {
        await childRuntime.destroy();
        // Slice E — drop the view's child deferred entries. Parent
        // subprocesses are untouched.
        if (childMcpBridge) {
          try {
            await childMcpBridge.close();
          } catch {
            /* */
          }
        }
        try {
          checkpointer.close();
        } catch {
          /* */
        }
      },
      runPromise,
    };
  };
}
