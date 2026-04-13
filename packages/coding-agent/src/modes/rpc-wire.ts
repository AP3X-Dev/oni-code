/**
 * RPC wiring — binds an `AgentRuntime`'s public surface onto an
 * `RpcContext`. Extracted out of `runtime.ts` (previously a ~3862-line
 * god file) so the runtime class itself owns state + lifecycle, and
 * the RPC binding is a free function that can grow without bloating
 * the class.
 *
 * Imports `AgentRuntime` as a type only — callers instantiate the
 * runtime and pass it in.
 */

import type { AgentRuntime } from "../runtime.js";
import type { RpcContext, RpcEvent } from "./rpc.js";
import type { HooksEngine } from "../hooks/index.js";
import type { BackgroundTask } from "../tools/background-bash-registry.js";

/**
 * S04 — redact a `BackgroundTask` for transport over RPC. `rolling_output`
 * is a Buffer (not JSON-safe); collapse to `rolling_output_size` + retain
 * the tail as UTF-8 for preview. Full output lives in the temp file or
 * streams via `bash_output_chunk` events.
 */
function redactTaskForRpc(task: BackgroundTask): Record<string, unknown> {
  return {
    task_id: task.task_id,
    agent_id: task.agent_id,
    cmd: task.cmd,
    cwd: task.cwd,
    started_at: task.started_at,
    pid: task.pid ?? null,
    state: task.state,
    rolling_output_size: task.rolling_output.length,
    rolling_output_tail: task.rolling_output.toString("utf8"),
    temp_file_path: task.temp_file_path,
    output_seq: task.output_seq,
    exit_code: task.exit_code,
    exit_signal: task.exit_signal,
    error: task.error,
    finished_at: task.finished_at,
    duration_ms: task.duration_ms,
    truncated: task.truncated,
  };
}

/**
 * Convenience: wire an AgentRuntime's hooks into an RpcContext so that RPC
 * prompt/steer/follow_up/abort commands drive a real graph turn.
 *
 * S05 — optionally wires permission manager hooks when a manager is supplied.
 */
export function wireRpcContext(
  ctx: RpcContext,
  runtime: AgentRuntime,
  extras?: {
    permissionManager?: import("../permissions/manager.js").PermissionManager;
    /** S06 — when present, `list_hooks` RPC enumerates from this engine. */
    hooksEngine?: HooksEngine;
  },
): void {
  ctx.onPrompt = async (args) => {
    await runtime.prompt({ text: args.text });
  };
  ctx.onSteer = async (text) => {
    runtime.steer(text);
  };
  ctx.onFollowUp = async (text) => {
    runtime.followUpMsg(text);
  };
  ctx.onAbort = async () => {
    runtime.abort();
  };
  ctx.onAbortBash = async () => {
    runtime.abortBash();
  };
  ctx.onCompact = async (customInstructions) => {
    await runtime.compactNow(customInstructions);
  };
  ctx.onSessionChange = (newSessionId) => {
    runtime.setThreadId(newSessionId);
  };
  ctx.onRollbackTurn = async (args) => runtime.rollbackTurn(args);
  // S09 — resume + clear_queue hooks. `resume` routes via the runtime's
  // stashed `resumeReport`; optional `thread_id` arg is informational (the
  // runtime only has one report at a time — multi-thread resume uses
  // `list_interrupted_turns` + per-thread runtime instances).
  ctx.onResume = async (args) => {
    void args.thread_id; // surfaced to the runtime via its current report
    return runtime.resume(args.strategy);
  };
  ctx.onClearQueue = async (args) => {
    const ids = runtime.clearQueue(args.queue);
    return { cleared_item_ids: ids };
  };
  // S10 — plan-mode hooks.
  ctx.onEnterPlanMode = async (args) =>
    runtime.enterPlanMode(
      args.plan_description !== undefined ? { plan_description: args.plan_description } : {},
    );
  ctx.onExitPlanMode = async (args) =>
    runtime.exitPlanMode({
      approved: args.approved,
      ...(args.plan_summary !== undefined ? { plan_summary: args.plan_summary } : {}),
    });
  ctx.onRollbackPlan = async (args) => runtime.rollbackPlan(args);
  // S11 — task lifecycle hooks. Caller identity is the runtime's own
  // agent_id when invoked through RPC (single-runtime-per-RPC-server).
  ctx.onTaskCreate = async (args) => {
    const r = await runtime.taskCreate(args, runtime.agentId);
    return { task: r.task, counts: r.counts };
  };
  ctx.onTaskUpdate = async (args) => {
    const r = await runtime.taskUpdate(args, runtime.agentId);
    return { task: r.task, counts: r.counts };
  };
  ctx.onTaskList = async (args) => {
    const tasks = runtime.taskList(args, runtime.agentId);
    return { tasks };
  };
  ctx.onTaskGet = async (args) => ({ task: runtime.taskGet(args.task_id) });
  ctx.onTaskStop = async (args) => {
    const r = await runtime.taskStop(args, runtime.agentId);
    return { task: r.task, counts: r.counts };
  };
  // S12-minimal — subagent lifecycle RPC hooks.
  ctx.onSpawnSubagent = async (args) => {
    const parsed: import("../types.js").SpawnSubagentArgs = {
      prompt: typeof args.prompt === "string" ? args.prompt : "",
    };
    if (args.agent_role === "subagent" || args.agent_role === "coordinator") {
      parsed.agent_role = args.agent_role;
    }
    if (typeof args.system_prompt === "string") parsed.system_prompt = args.system_prompt;
    if (typeof args.model === "string") parsed.model = args.model;
    if (Array.isArray(args.tool_allowlist)) {
      parsed.tool_allowlist = (args.tool_allowlist as unknown[]).filter(
        (v): v is string => typeof v === "string",
      );
    }
    if (
      args.permission_mode === "allow" ||
      args.permission_mode === "auto" ||
      args.permission_mode === "interactive" ||
      args.permission_mode === "plan" ||
      args.permission_mode === "deny"
    ) {
      parsed.permission_mode = args.permission_mode as import("../types.js").PermissionMode;
    }
    if (Array.isArray(args.permission_rules_patch)) {
      parsed.permission_rules_patch = args.permission_rules_patch as import("../types.js").Rule[];
    }
    if (
      args.execution_mode === "sync" ||
      args.execution_mode === "async" ||
      args.execution_mode === "worktree"
    ) {
      parsed.execution_mode = args.execution_mode as import("../types.js").SubagentExecutionMode;
    }
    if (typeof args.timeout_ms === "number") parsed.timeout_ms = args.timeout_ms;
    if (typeof args.worktree_path === "string") parsed.worktree_path = args.worktree_path;
    if (args.auto_background_after_ms === null) {
      parsed.auto_background_after_ms = null;
    } else if (typeof args.auto_background_after_ms === "number") {
      parsed.auto_background_after_ms = args.auto_background_after_ms;
    }
    if (typeof args.metadata === "object" && args.metadata !== null) {
      parsed.metadata = args.metadata as Record<string, unknown>;
    }
    if (typeof args.task_id === "string") parsed.task_id = args.task_id;
    return runtime.spawnSubagent(parsed);
  };
  ctx.onAbortSubagent = async (args) => {
    const ack = await runtime.abortSubagent(args.subagent_id, args.reason);
    return { ack };
  };
  // S12-extended — SendMessage / WaitSubagent / ListSubagents / Prune / Get.
  ctx.onSendMessage = async (args) => {
    const sArgs: {
      subagent_id: string;
      message: string;
      wait?: boolean;
      timeout_ms?: number;
    } = { subagent_id: args.subagent_id, message: args.message };
    if (typeof args.wait === "boolean") sArgs.wait = args.wait;
    if (typeof args.timeout_ms === "number") sArgs.timeout_ms = args.timeout_ms;
    return runtime.sendMessageToSubagent(sArgs);
  };
  ctx.onWaitSubagent = async (args) => {
    try {
      const r = await runtime.waitSubagent(args);
      const resp: {
        subagent_id: string;
        status: "completed" | "failed" | "aborted";
        halt_reason?: string;
        summary?: string;
        timed_out: boolean;
      } = {
        subagent_id: args.subagent_id,
        status: r.status as "completed" | "failed" | "aborted",
        timed_out: false,
      };
      if (r.halt_reason !== undefined) resp.halt_reason = r.halt_reason;
      if (r.handle.summary !== undefined) resp.summary = r.handle.summary;
      return resp;
    } catch (e) {
      const msg = (e as Error).message;
      if (msg.startsWith("ESUBAGENT_WAIT_TIMEOUT")) {
        return {
          subagent_id: args.subagent_id,
          status: "failed" as const,
          halt_reason: "wait_timeout",
          timed_out: true,
        };
      }
      throw e;
    }
  };
  ctx.onListSubagents = async (args) => {
    const scopeArg: { scope?: "direct" | "lineage" } = {};
    if (args.scope) scopeArg.scope = args.scope;
    return { subagents: runtime.listSubagents(scopeArg) };
  };
  ctx.onPruneSubagent = async (args) => {
    const pArgs: { subagent_id: string; remove_worktree?: boolean } = {
      subagent_id: args.subagent_id,
    };
    if (typeof args.remove_worktree === "boolean") pArgs.remove_worktree = args.remove_worktree;
    const r = await runtime.pruneSubagent(pArgs);
    // Normalize to { pruned: boolean } — runtime returns handle or similar.
    return { pruned: typeof r === "object" && r !== null && "pruned" in r ? Boolean((r as { pruned: unknown }).pruned) : true };
  };
  ctx.onGetSubagent = async (args) => ({ subagent: runtime.getSubagent(args) });
  // S12b — crash-resume reconstruction RPC.
  ctx.onResumeSubagent = async (args) => {
    const sub = await runtime.resumeSubagent({ subagent_id: args.subagent_id });
    return { subagent: sub };
  };
  // S13 — multi-topology swarm orchestration RPC.
  ctx.onRunSwarm = async (args) => runtime.runSwarm(args);
  // S14 — coordinator mode + scratchpad RPCs.
  ctx.onStartCoordinator = async (args) => runtime.startCoordinator(args);
  ctx.onListCoordinatorWorkers = async (args) => ({
    coordinator_id: args.coordinator_id,
    workers: runtime.listCoordinatorWorkers({ coordinator_id: args.coordinator_id }),
  });
  ctx.onScratchpadRead = async (args) => {
    const sp = runtime.getScratchpad(args.coordinator_id);
    if (!sp) throw new Error(`ECOORDINATOR_NOT_FOUND: ${args.coordinator_id}`);
    if (args.key !== undefined) {
      return { value: sp.read(args.key) ?? "" };
    }
    return { value: sp.snapshot() };
  };
  ctx.onScratchpadWrite = async (args) => {
    const sp = runtime.getScratchpad(args.coordinator_id);
    if (!sp) throw new Error(`ECOORDINATOR_NOT_FOUND: ${args.coordinator_id}`);
    sp.write(args.key, args.value);
    (runtime as unknown as { deps: { emit: (e: unknown) => void } }).deps.emit({
      type: "scratchpad_written",
      coordinator_id: args.coordinator_id,
      key: args.key,
      bytes: sp.size().bytes,
      op: "write",
    } as unknown as RpcEvent);
    return { ok: true };
  };
  ctx.onScratchpadAppend = async (args) => {
    const sp = runtime.getScratchpad(args.coordinator_id);
    if (!sp) throw new Error(`ECOORDINATOR_NOT_FOUND: ${args.coordinator_id}`);
    sp.append(args.key, args.value);
    (runtime as unknown as { deps: { emit: (e: unknown) => void } }).deps.emit({
      type: "scratchpad_written",
      coordinator_id: args.coordinator_id,
      key: args.key,
      bytes: sp.size().bytes,
      op: "append",
    } as unknown as RpcEvent);
    return { ok: true };
  };
  ctx.onScratchpadDelete = async (args) => {
    const sp = runtime.getScratchpad(args.coordinator_id);
    if (!sp) throw new Error(`ECOORDINATOR_NOT_FOUND: ${args.coordinator_id}`);
    const deleted = sp.delete(args.key);
    return { deleted };
  };
  // S04 — background bash task RPC hooks.
  ctx.onBashTaskList = async (args) => {
    const filter: { agent_id?: string; state?: "running" | "finished" } = {};
    if (args.agent_id) filter.agent_id = args.agent_id;
    if (args.state) filter.state = args.state;
    const tasks = runtime.bashRegistry.list(filter);
    return { tasks: tasks.map(redactTaskForRpc) };
  };
  ctx.onBashTaskGet = async (args) => {
    const task = runtime.bashRegistry.get(args.task_id);
    return { task: task ? redactTaskForRpc(task) : null };
  };
  ctx.onBashTaskKill = async (args) => {
    const opts: { signal?: "SIGTERM" | "SIGKILL" } = {};
    if (args.signal) opts.signal = args.signal;
    return runtime.bashRegistry.kill(args.task_id, opts);
  };
  // S19-minimal — MCP bridge read-side hooks.
  if (runtime.mcpBridge) {
    const bridge = runtime.mcpBridge;
    ctx.onMcpListServers = async () => ({ servers: bridge.listServers() });
    ctx.onMcpListTools = async (args) => {
      const tools = bridge.listTools(args.server);
      return {
        tools: tools.map((t) => ({
          name: t.name,
          description: t.description,
          inputSchema: t.inputSchema,
        })),
      };
    };
    // S19b — MCP resources.
    ctx.onMcpListResources = async (args) => ({
      resources: (await bridge.listResources(args.server)).map((r) => ({
        uri: r.uri,
        name: r.name,
        ...(r.description !== undefined ? { description: r.description } : {}),
        ...(r.mimeType !== undefined ? { mimeType: r.mimeType } : {}),
      })),
    });
    ctx.onMcpReadResource = async (args) => {
      const result = await bridge.readResource(args.server, args.uri);
      return {
        contents: result.contents.map((c) => ({
          uri: c.uri,
          ...(c.mimeType !== undefined ? { mimeType: c.mimeType } : {}),
          ...(c.text !== undefined ? { text: c.text } : {}),
          ...(c.blob !== undefined ? { blob: c.blob } : {}),
        })),
      };
    };
    // S19c — MCP prompts.
    ctx.onMcpListPrompts = async (args) => ({
      prompts: (await bridge.listPrompts(args.server)).map((p) => ({
        name: p.name,
        ...(p.description !== undefined ? { description: p.description } : {}),
        ...(p.arguments !== undefined ? { arguments: p.arguments } : {}),
      })),
    });
    ctx.onMcpGetPrompt = async (args) => {
      const result = await bridge.getPrompt(args.server, args.name, args.arguments);
      return {
        ...(result.description !== undefined ? { description: result.description } : {}),
        messages: result.messages.map((m) => ({ role: m.role, content: m.content })),
      };
    };
    // Slice D — surface server-originated elicitation prompts as runtime
    // events so the UI/SDK layer can collect a response and route back.
    bridge.setElicitationListener((event) => {
      (runtime as unknown as { deps: { emit: (e: unknown) => void } }).deps.emit({
        type: "elicitation_prompt",
        server_id: event.server_id,
        prompt_id: event.prompt_id,
        method: event.method,
        params: event.params,
      } as unknown as RpcEvent);
    });
    ctx.onMcpElicitationResolve = async (args) => bridge.resolveElicitation(args.prompt_id, args.response);
  }

  // S18 — tool_search RPC. Only wired when both a deferred registry and a
  // tool host are present on the runtime.
  if (runtime.deferredTools && runtime.toolHost) {
    const registry = runtime.deferredTools;
    const host = runtime.toolHost;
    ctx.onToolSearch = async (args) => {
      const query = args.query;
      const max_results = Math.max(1, Math.min(25, args.max_results ?? 5));
      const tools: Array<{
        name: string;
        description: string;
        parameters: Record<string, unknown>;
        score?: number;
      }> = [];
      const missing: string[] = [];
      if (query.toLowerCase().startsWith("select:")) {
        const names = query
          .slice("select:".length)
          .split(",")
          .map((n) => n.trim())
          .filter((n) => n.length > 0);
        for (const name of names) {
          const d = registry.get(name);
          if (d) {
            tools.push({
              name: d.name,
              description: d.description,
              parameters: d.parameters,
              score: 1,
            });
          } else {
            missing.push(name);
          }
        }
        tools.splice(max_results);
      } else {
        const hits = registry.search(query, { max_results });
        for (const h of hits) {
          tools.push({
            name: h.name,
            description: h.description,
            parameters: h.parameters,
            score: h.score,
          });
        }
      }
      const promoted: string[] = [];
      for (const t of tools) {
        if (registry.promote(t.name, host)) promoted.push(t.name);
      }
      const result: {
        tools: typeof tools;
        missing?: string[];
        promoted: string[];
      } = { tools, promoted };
      if (missing.length > 0) result.missing = missing;
      return result;
    };
  }

  // S17 — cursor-based tail + optional follow on a background bash task.
  ctx.onMonitorBashTask = async (args) => {
    const task_id = args.task_id;
    const cursor = args.cursor ?? 0;
    const follow = args.follow === true;
    const timeoutMs = args.timeout_ms ?? 500;
    const maxBytes = args.max_bytes ?? 64 * 1024;

    const snapshot = runtime.bashRegistry.get(task_id);
    if (!snapshot) throw new Error(`ETASK_NOT_FOUND: ${task_id}`);

    async function readOnce(): Promise<ReturnType<typeof runtime.bashRegistry.readTail>> {
      return runtime.bashRegistry.readTail(task_id, cursor, { max_bytes: maxBytes });
    }
    let tail = await readOnce();
    if (!tail) throw new Error(`ETASK_NOT_FOUND: ${task_id}`);

    // Follow loop: wait until new bytes arrive OR the task exits the running
    // state OR the timeout elapses. Poll on 50 ms; temp-file writes are buffered
    // but the registry forwards chunks synchronously, so latency is minimal.
    if (follow && tail.task_state === "running" && tail.next_cursor === cursor) {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, Math.min(50, Math.max(0, deadline - Date.now()))));
        const t = await readOnce();
        if (!t) break;
        if (t.next_cursor > cursor || t.task_state !== "running") {
          tail = t;
          break;
        }
      }
    }

    const task = runtime.bashRegistry.get(task_id);
    return {
      task_id,
      agent_id: task?.agent_id ?? snapshot.agent_id,
      state: tail.task_state,
      output: tail.output,
      next_cursor: tail.next_cursor,
      seq: tail.seq,
      finished: tail.task_state !== "running",
      exit_code: task?.exit_code ?? null,
      exit_signal: task?.exit_signal ?? null,
      duration_ms: task?.duration_ms ?? null,
      truncated: task?.truncated ?? false,
    };
  };
  // S05 — permission_decide always wires to the runtime's prompt registry.
  ctx.onPermissionDecide = async (args) => {
    const ack = runtime.resolvePermissionPrompt(args.prompt_id, args.effect, args.reason);
    return { ack };
  };
  // S05 — rule / mode management requires a PermissionManager.
  if (extras?.permissionManager) {
    const pm = extras.permissionManager;
    ctx.onSetPermissionMode = async (args) => pm.setMode(args.mode);
    ctx.onSetPermissionRule = async (args) => {
      const { rule_id } = await pm.addRule(args.rule, args.scope ?? "local");
      return { rule_id, source: "local" as const };
    };
    ctx.onDeletePermissionRule = async (args) => pm.deleteRule(args.rule_id, args.scope ?? "local");
    ctx.onListPermissionRules = async (args) => ({
      rules: pm.listRules(args.scope),
    });
  }
  // S06 — list_hooks requires a hooks engine. When absent the rpc handler
  // falls back to an empty list (see `list_hooks` in rpc.ts).
  if (extras?.hooksEngine) {
    const he = extras.hooksEngine;
    ctx.onListHooks = async (args) => {
      const ev = args.event as import("../hooks/index.js").HookEventName | undefined;
      const flat = he.list(ev);
      return {
        hooks: flat.map((h) => ({
          event: h.event,
          name: h.name,
          spec: h.spec as unknown as Record<string, unknown>,
        })),
      };
    };
  }
}
