import { OutputGuard, type StdoutLike } from "../output-guard.js";
import type {
  RpcContext,
  RpcEvent,
  RpcCommandEnvelope,
  RpcResponse,
} from "./rpc-types.js";
export type {
  RpcCommandEnvelope,
  RpcResponse,
  RpcEvent,
  TurnHaltedEvent,
  ToolRolledBackEvent,
  ToolRetryEvent,
  RpcContext,
} from "./rpc-types.js";
import * as taskHandlers from "./rpc-handlers/task.js";
import * as subagentHandlers from "./rpc-handlers/subagent.js";
import * as mcpHandlers from "./rpc-handlers/mcp.js";
import * as permissionHandlers from "./rpc-handlers/permission.js";
import * as lspHandlers from "./rpc-handlers/lsp.js";
import * as webHandlers from "./rpc-handlers/web.js";
import * as swarmHandlers from "./rpc-handlers/swarm.js";
import * as sessionHandlers from "./rpc-handlers/session.js";
import * as planModeHandlers from "./rpc-handlers/plan-mode.js";
import * as skillsHandlers from "./rpc-handlers/skills.js";
import * as bashTaskHandlers from "./rpc-handlers/bash-tasks.js";
import * as monitorHandlers from "./rpc-handlers/monitor.js";
import * as resumeHandlers from "./rpc-handlers/resume.js";
import * as graphTurnHandlers from "./rpc-handlers/graph-turn.js";


export type RpcHandler = (args: Record<string, unknown>, ctx: RpcContext) => Promise<unknown>;

const NOT_IMPLEMENTED = new Set<string>();

/**
 * Opt-8 Item #7 — exported so extracted handler groups under
 * `rpc-handlers/*` can use the same graph-hook presence check. Kept
 * as an assertion function so call sites narrow the hook to a
 * callable after one check.
 */
export function requireGraphHook(
  hook: unknown,
  name: string,
): asserts hook is (...args: never[]) => Promise<void> {
  if (typeof hook !== "function") {
    throw new Error(`RPC command "${name}" requires the runtime to supply a graph-turn hook`);
  }
}

export function createRpcHandlers(): Record<string, RpcHandler> {
  return {
    async get_commands() {
      return Object.keys(createRpcHandlers()).sort();
    },

    // ---- session index + mutation ----
    list_sessions: sessionHandlers.listSessions,
    get_state: sessionHandlers.getState,
    get_messages: sessionHandlers.getMessages,
    get_session_stats: sessionHandlers.getSessionStats,
    get_fork_entries: sessionHandlers.getForkEntries,
    new_session: sessionHandlers.newSession,
    switch_session: sessionHandlers.switchSession,
    set_session_name: sessionHandlers.setSessionName,

    // ---- model / thinking ----
    get_available_models: sessionHandlers.getAvailableModels,
    set_model: sessionHandlers.setModel,
    set_thinking_level: sessionHandlers.setThinkingLevel,

    // ---- toggles ----
    set_auto_compaction: sessionHandlers.setAutoCompaction,
    set_auto_retry: sessionHandlers.setAutoRetry,

    // ---- tree ops ----
    fork: sessionHandlers.fork,

    // ---- graph-turn commands (require caller-supplied hooks) ----
    // ---- graph-turn commands (require caller-supplied hooks) ----
    prompt: graphTurnHandlers.promptHandler,
    steer: graphTurnHandlers.steer,
    follow_up: graphTurnHandlers.followUp,
    abort: graphTurnHandlers.abort,
    abort_bash: graphTurnHandlers.abortBash,
    compact: graphTurnHandlers.compact,
    get_compaction_status: graphTurnHandlers.getCompactionStatus,
    rollback_turn: graphTurnHandlers.rollbackTurn,
    // S04 — background bash task introspection.
    bash_task_list: bashTaskHandlers.bashTaskList,
    bash_task_get: bashTaskHandlers.bashTaskGet,
    bash_task_kill: bashTaskHandlers.bashTaskKill,
    // S19-minimal — MCP bridge introspection.
    mcp_list_servers: mcpHandlers.mcpListServers,
    mcp_list_tools: mcpHandlers.mcpListTools,
    mcp_list_resources: mcpHandlers.mcpListResources,
    mcp_read_resource: mcpHandlers.mcpReadResource,
    mcp_list_prompts: mcpHandlers.mcpListPrompts,
    mcp_get_prompt: mcpHandlers.mcpGetPrompt,
    mcp_elicitation_resolve: mcpHandlers.mcpElicitationResolve,
    // S18 — tool-search RPC (routes to deferred-tool registry).
    // S17 + S18 — monitor + tool-search
    tool_search: monitorHandlers.toolSearch,
    monitor_bash_task: monitorHandlers.monitorBashTask,

    // ---------------------------------------------------- S05 — permissions
    set_permission_mode: permissionHandlers.setPermissionMode,
    set_permission_rule: permissionHandlers.setPermissionRule,
    delete_permission_rule: permissionHandlers.deletePermissionRule,
    list_permission_rules: permissionHandlers.listPermissionRules,
    // ----------------------------------------- S06 hooks + S07 skills
    list_hooks: skillsHandlers.listHooks,
    list_skills: skillsHandlers.listSkills,
    invoke_skill: skillsHandlers.invokeSkill,

    // ----------------------------------------------------------- S09 resume + queue
    resume: resumeHandlers.resume,
    list_interrupted_turns: resumeHandlers.listInterruptedTurns,
    list_queue: resumeHandlers.listQueue,
    clear_queue: resumeHandlers.clearQueue,

    // ---------------------------------------------------------- S10 plan mode
    enter_plan_mode: planModeHandlers.enterPlanMode,
    exit_plan_mode: planModeHandlers.exitPlanMode,
    rollback_plan: planModeHandlers.rollbackPlan,
    list_plans: planModeHandlers.listPlans,
    get_plan: planModeHandlers.getPlan,

    // ------------------------------------------------------------ S11 tasks
    task_create: taskHandlers.taskCreate,
    task_update: taskHandlers.taskUpdate,
    task_list: taskHandlers.taskList,
    task_get: taskHandlers.taskGet,
    task_stop: taskHandlers.taskStop,

    // ---------------------------------------------------- S12 subagents
    spawn_subagent: subagentHandlers.spawnSubagent,
    abort_subagent: subagentHandlers.abortSubagent,
    send_message: subagentHandlers.sendMessage,
    wait_subagent: subagentHandlers.waitSubagent,
    list_subagents: subagentHandlers.listSubagents,
    prune_subagent: subagentHandlers.pruneSubagent,
    get_subagent: subagentHandlers.getSubagent,
    resume_subagent: subagentHandlers.resumeSubagent,

    // ------------------------------------------- S13 swarm + S14 coordinator
    run_swarm: swarmHandlers.runSwarm,
    start_coordinator: swarmHandlers.startCoordinator,
    scratchpad_read: swarmHandlers.scratchpadRead,
    scratchpad_write: swarmHandlers.scratchpadWrite,
    scratchpad_append: swarmHandlers.scratchpadAppend,
    scratchpad_delete: swarmHandlers.scratchpadDelete,
    list_coordinator_workers: swarmHandlers.listCoordinatorWorkers,

    // -------------------------------------------------------------- S15 LSP
    lsp_goto_definition: lspHandlers.lspGotoDefinition,
    lsp_find_references: lspHandlers.lspFindReferences,
    lsp_hover: lspHandlers.lspHover,
    lsp_workspace_symbols: lspHandlers.lspWorkspaceSymbols,
    lsp_list_servers: lspHandlers.lspListServers,
    lsp_shutdown_server: lspHandlers.lspShutdownServer,

    // -------------------------------------------------------------- S16 web
    web_fetch: webHandlers.webFetch,
    web_search: webHandlers.webSearch,

    permission_decide: permissionHandlers.permissionDecide,
  };
}

export async function handleRpcLine(
  line: string,
  handlers: Record<string, RpcHandler>,
  ctx: RpcContext,
  guard: OutputGuard,
): Promise<void> {
  let envelope: RpcCommandEnvelope;
  try {
    envelope = JSON.parse(line) as RpcCommandEnvelope;
  } catch {
    guard.emit({ type: "response", command: "(unknown)", success: false, error: "invalid JSON" } as RpcResponse);
    return;
  }
  const cmdType = envelope.type;
  const handler = handlers[cmdType];
  if (!handler) {
    const resp: RpcResponse = {
      type: "response",
      command: cmdType,
      success: false,
      error: `unknown command: ${cmdType}`,
    };
    if (envelope.id !== undefined) resp.id = envelope.id;
    guard.emit(resp);
    return;
  }
  // Strip protocol-level fields before handing args to handler.
  const args: Record<string, unknown> = { ...envelope };
  delete args.type;
  delete args.id;
  try {
    const data = await handler(args, ctx);
    const resp: RpcResponse = {
      type: "response",
      command: cmdType,
      success: true,
    };
    if (envelope.id !== undefined) resp.id = envelope.id;
    if (data !== undefined) resp.data = data;
    guard.emit(resp);
  } catch (e) {
    const resp: RpcResponse = {
      type: "response",
      command: cmdType,
      success: false,
      error: (e as Error).message ?? String(e),
    };
    if (envelope.id !== undefined) resp.id = envelope.id;
    guard.emit(resp);
  }
  void NOT_IMPLEMENTED;
}

/**
 * Run the RPC server loop. Reads newline-delimited JSON commands from
 * `stdin`; writes responses and events as newline-delimited JSON to
 * `stdout`. Returns when stdin closes.
 */
export async function runRpcServer(opts: {
  stdin: AsyncIterable<string>;
  stdout: StdoutLike;
  ctx: RpcContext;
  handlers?: Record<string, RpcHandler>;
}): Promise<void> {
  const handlers = opts.handlers ?? createRpcHandlers();
  const guard = new OutputGuard({ target: opts.stdout, jsonLines: true });
  // Route ctx.emitEvent through the guard so handlers + graph-turn hooks can
  // publish events (turn_start, tool_update, queue_update, state_change, etc.).
  opts.ctx.emitEvent = (event: RpcEvent) => guard.emit(event);
  guard.emit({ type: "agent_start", session_id: opts.ctx.currentSessionId ?? "" });
  try {
    for await (const rawLine of opts.stdin) {
      const line = rawLine.trim();
      if (line.length === 0) continue;
      await handleRpcLine(line, handlers, opts.ctx, guard);
    }
  } finally {
    guard.emit({ type: "agent_end", session_id: opts.ctx.currentSessionId ?? "" });
    guard.close();
  }
}
