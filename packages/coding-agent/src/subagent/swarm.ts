/**
 * S13 — multi-topology swarm orchestration. Composes on top of
 * `runtime.spawnSubagent` / `waitSubagent` / `abortSubagent`. Topologies:
 * fan_out, sequential, race, debate.
 *
 * The runtime exposes `runSwarm(args)` as a thin re-export over `runSwarm()`
 * here. The `Swarm` tool wraps the runtime method.
 *
 * Lifecycle events (bubbled via `parent.deps.emit`):
 *   - swarm_started        { swarm_id, topology, task_count }
 *   - swarm_task_spawned   { swarm_id, index, subagent_id }
 *   - swarm_task_completed { swarm_id, index, subagent_id, status, halt_reason?, summary? }
 *   - swarm_completed      { swarm_id, status, winner_index?, final_summary? }
 *   - swarm_failed         { swarm_id, reason }
 *   - swarm_aborted        { swarm_id, reason }
 *   - swarm_timed_out      { swarm_id }
 *
 * Worker subagents always receive `metadata.swarm_id` + `metadata.swarm_index`
 * — caller-supplied metadata is shallow-merged on top.
 */

import { randomUUID } from "node:crypto";
import type { AgentRuntime } from "../runtime.js";
import type {
  SpawnSubagentArgs,
  SwarmArgs,
  SwarmResult,
  SwarmTaskResult,
  SwarmTaskSpec,
} from "../types.js";
import type { RpcEvent } from "../modes/rpc.js";

export class SwarmValidationError extends Error {
  constructor(public readonly code: string, message: string) {
    super(message);
    this.name = "SwarmValidationError";
  }
}

function validateArgs(args: SwarmArgs): void {
  if (
    args.topology !== "fan_out" &&
    args.topology !== "sequential" &&
    args.topology !== "race" &&
    args.topology !== "debate"
  ) {
    throw new SwarmValidationError(
      "ESWARM_INVALID_TOPOLOGY",
      `ESWARM_INVALID_TOPOLOGY: "${String(args.topology)}"`,
    );
  }
  if (!Array.isArray(args.tasks) || args.tasks.length === 0) {
    throw new SwarmValidationError(
      "ESWARM_NO_TASKS",
      "ESWARM_NO_TASKS: at least one task is required",
    );
  }
  const minTasks = args.topology === "sequential" ? 1 : 2;
  if (args.tasks.length < minTasks) {
    throw new SwarmValidationError(
      "ESWARM_TOO_FEW_TASKS",
      `ESWARM_TOO_FEW_TASKS: topology "${args.topology}" requires ≥${minTasks} tasks`,
    );
  }
  for (let i = 0; i < args.tasks.length; i++) {
    const t = args.tasks[i];
    if (!t || typeof t.prompt !== "string" || t.prompt.length === 0) {
      throw new SwarmValidationError(
        "ESWARM_INVALID_TASK",
        `ESWARM_INVALID_TASK: tasks[${i}].prompt is required`,
      );
    }
  }
}

function buildSpawnArgs(
  task: SwarmTaskSpec,
  swarm_id: string,
  swarm_index: number,
  allowNested: boolean,
): SpawnSubagentArgs {
  const md: Record<string, unknown> = {
    ...(task.metadata ?? {}),
    swarm_id,
    swarm_index,
  };
  // Default worker tool_allowlist: respect caller's value verbatim. When the
  // caller omits it, runtime.spawnSubagent applies strip_tools_by_default,
  // which we extend (only for swarm workers) by also stripping `Swarm` itself
  // unless allow_nested is true. We handle "Swarm-stripping" by inserting a
  // sentinel allowlist when caller has no allowlist; runtime-level default
  // allowlist computation already strips other lifecycle tools.
  let tool_allowlist = task.tool_allowlist;
  if (tool_allowlist && !allowNested) {
    tool_allowlist = tool_allowlist.filter((t) => t !== "Swarm");
  }
  const out: SpawnSubagentArgs = {
    prompt: task.prompt,
    execution_mode: task.execution_mode ?? "async",
    metadata: md,
    auto_background_after_ms: null, // swarm orchestrator manages timing
  };
  if (task.agent_role !== undefined) out.agent_role = task.agent_role;
  if (tool_allowlist !== undefined) out.tool_allowlist = tool_allowlist;
  if (task.permission_mode !== undefined) out.permission_mode = task.permission_mode;
  if (task.permission_rules_patch !== undefined) {
    out.permission_rules_patch = task.permission_rules_patch;
  }
  if (task.system_prompt !== undefined) out.system_prompt = task.system_prompt;
  if (task.model !== undefined) out.model = task.model;
  if (task.timeout_ms !== undefined) out.timeout_ms = task.timeout_ms;
  if (task.worktree_path !== undefined) out.worktree_path = task.worktree_path;
  return out;
}

type WorkerHandle = {
  index: number;
  subagent_id: string;
  /** Resolves to the terminal status. Filled via `waitSubagent`. */
  terminalPromise: Promise<SwarmTaskResult>;
};

function emit(parent: AgentRuntime, event: RpcEvent): void {
  try {
    parent._internals().deps.emit(event);
  } catch {
    /* best-effort */
  }
}

/** Pick the lifecycle event-type for a swarm aggregate status. */
function endEventType(
  status: "completed" | "failed" | "aborted" | "timed_out",
): "swarm_completed" | "swarm_failed" | "swarm_aborted" | "swarm_timed_out" {
  if (status === "completed") return "swarm_completed";
  if (status === "aborted") return "swarm_aborted";
  if (status === "timed_out") return "swarm_timed_out";
  return "swarm_failed";
}

async function spawnAndTrack(
  parent: AgentRuntime,
  task: SwarmTaskSpec,
  index: number,
  swarm_id: string,
  allowNested: boolean,
): Promise<WorkerHandle> {
  const spawnArgs = buildSpawnArgs(task, swarm_id, index, allowNested);
  const spawnRes = await parent.spawnSubagent(spawnArgs);
  emit(parent, {
    type: "swarm_task_spawned",
    swarm_id,
    index,
    subagent_id: spawnRes.subagent_id,
  });
  // Build the terminal-tracking promise: prefer waitSubagent for async/sync
  // results. spawnSubagent's return (status) covers sync; for async we wait.
  const terminalPromise: Promise<SwarmTaskResult> = (async () => {
    let status: SwarmTaskResult["status"];
    let halt_reason: string | undefined;
    let summary: string | undefined;
    if (
      spawnRes.status === "completed" ||
      spawnRes.status === "failed" ||
      spawnRes.status === "aborted"
    ) {
      status = spawnRes.status;
      halt_reason = spawnRes.halt_reason;
      summary = spawnRes.summary;
    } else {
      // running / backgrounded — wait for terminal.
      try {
        const w = await parent.waitSubagent({
          subagent_id: spawnRes.subagent_id,
          timeout_ms: task.timeout_ms ?? 600_000,
        });
        status = w.status as SwarmTaskResult["status"];
        if (w.halt_reason !== undefined) halt_reason = w.halt_reason;
        if (w.handle.summary !== undefined) summary = w.handle.summary;
      } catch (e) {
        const msg = (e as Error).message ?? "";
        status = msg.startsWith("ESUBAGENT_WAIT_TIMEOUT") ? "failed" : "failed";
        halt_reason = msg;
      }
    }
    const out: SwarmTaskResult = {
      index,
      subagent_id: spawnRes.subagent_id,
      status,
    };
    if (halt_reason !== undefined) out.halt_reason = halt_reason;
    if (summary !== undefined) out.summary = summary;
    emit(parent, {
      type: "swarm_task_completed",
      swarm_id,
      index,
      subagent_id: spawnRes.subagent_id,
      status,
      ...(halt_reason !== undefined ? { halt_reason } : {}),
      ...(summary !== undefined ? { summary } : {}),
    });
    return out;
  })();
  return {
    index,
    subagent_id: spawnRes.subagent_id,
    terminalPromise,
  };
}

function aggregateStatus(
  tasks: SwarmTaskResult[],
): "completed" | "failed" | "aborted" {
  if (tasks.some((t) => t.status === "aborted")) return "aborted";
  if (tasks.some((t) => t.status === "failed" || t.status === "cancelled")) {
    return "failed";
  }
  return "completed";
}

async function runFanOut(
  parent: AgentRuntime,
  args: SwarmArgs,
  swarm_id: string,
  allowNested: boolean,
  startedAt: number,
): Promise<SwarmResult> {
  // Spawn all tasks concurrently.
  const handles = await Promise.all(
    args.tasks.map((t, i) => spawnAndTrack(parent, t, i, swarm_id, allowNested)),
  );
  const results = await Promise.all(handles.map((h) => h.terminalPromise));
  results.sort((a, b) => a.index - b.index);
  const status = aggregateStatus(results);
  const result: SwarmResult = {
    swarm_id,
    topology: "fan_out",
    status,
    tasks: results,
    duration_ms: Date.now() - startedAt,
  };
  emit(parent, {
    type: endEventType(status),
    swarm_id,
    status,
    ...(status !== "completed" ? { reason: status } : {}),
  });
  return result;
}

async function runSequential(
  parent: AgentRuntime,
  args: SwarmArgs,
  swarm_id: string,
  allowNested: boolean,
  startedAt: number,
): Promise<SwarmResult> {
  const results: SwarmTaskResult[] = [];
  let priorSummary: string | undefined;
  let final_summary: string | undefined;
  const continueOnError = args.continue_on_error === true;
  for (let i = 0; i < args.tasks.length; i++) {
    const baseTask = args.tasks[i]!;
    const taskWithHandoff: SwarmTaskSpec = priorSummary
      ? { ...baseTask, prompt: `${baseTask.prompt}\n\n[Prior task summary: ${priorSummary}]` }
      : baseTask;
    const handle = await spawnAndTrack(parent, taskWithHandoff, i, swarm_id, allowNested);
    const r = await handle.terminalPromise;
    results.push(r);
    if (r.summary !== undefined) {
      priorSummary = r.summary;
      final_summary = r.summary;
    }
    if (r.status !== "completed" && !continueOnError) {
      break;
    }
  }
  const status = aggregateStatus(results);
  const result: SwarmResult = {
    swarm_id,
    topology: "sequential",
    status,
    tasks: results,
    duration_ms: Date.now() - startedAt,
  };
  if (final_summary !== undefined) result.final_summary = final_summary;
  emit(parent, {
    type: endEventType(status),
    swarm_id,
    status,
    ...(status !== "completed" ? { reason: status } : {}),
  });
  return result;
}

async function runRace(
  parent: AgentRuntime,
  args: SwarmArgs,
  swarm_id: string,
  allowNested: boolean,
  startedAt: number,
  swarmTimeoutMs: number,
  raceLoserGraceMs: number,
): Promise<SwarmResult> {
  const handles = await Promise.all(
    args.tasks.map((t, i) => spawnAndTrack(parent, t, i, swarm_id, allowNested)),
  );
  // Race for first `completed`. Track all terminal results too so we can
  // assemble the final task array.
  let winnerIndex = -1;
  const observed: SwarmTaskResult[] = new Array(handles.length);
  // Each terminalPromise also adds to observed map.
  const tagged = handles.map((h) =>
    h.terminalPromise.then((r) => {
      observed[r.index] = r;
      return r;
    }),
  );
  const swarmTimeout = new Promise<"timeout">((resolve) =>
    setTimeout(() => resolve("timeout"), swarmTimeoutMs),
  );
  // Wait for either first `completed` or all-terminal or swarm timeout.
  const winnerPromise: Promise<SwarmTaskResult | "timeout"> = new Promise(
    (resolve) => {
      let settled = false;
      const settleWinner = (r: SwarmTaskResult) => {
        if (settled) return;
        settled = true;
        resolve(r);
      };
      for (const t of tagged) {
        void t.then((r) => {
          if (r.status === "completed") settleWinner(r);
        });
      }
      // If all losers terminate without any completion, settle with the
      // worst-status loser so caller doesn't deadlock.
      void Promise.allSettled(tagged).then(() => {
        if (settled) return;
        // No completed task — pick the first observed terminal (any) for
        // shape; the caller will compute aggregate.
        const any = observed.find((x) => x !== undefined);
        if (any) settleWinner(any);
      });
      void swarmTimeout.then(() => {
        if (settled) return;
        settled = true;
        resolve("timeout");
      });
    },
  );
  const winner = await winnerPromise;
  if (winner === "timeout") {
    // Abort all in-flight workers.
    for (const h of handles) {
      if (observed[h.index] === undefined) {
        try {
          await parent.abortSubagent(h.subagent_id, "swarm_timeout");
        } catch {
          /* best-effort */
        }
      }
    }
    // Best-effort wait for graces.
    const grace = new Promise<void>((resolve) =>
      setTimeout(resolve, raceLoserGraceMs),
    );
    await Promise.race([Promise.allSettled(tagged), grace]);
    // Build task array from whatever terminal happened.
    const tasks: SwarmTaskResult[] = handles.map((h) =>
      observed[h.index] ?? {
        index: h.index,
        subagent_id: h.subagent_id,
        status: "cancelled" as const,
        halt_reason: "swarm_timeout",
      },
    );
    const result: SwarmResult = {
      swarm_id,
      topology: "race",
      status: "timed_out",
      tasks,
      duration_ms: Date.now() - startedAt,
    };
    emit(parent, { type: "swarm_timed_out", swarm_id });
    return result;
  }
  if (winner.status === "completed") {
    winnerIndex = winner.index;
    // Cancel losers.
    for (const h of handles) {
      if (h.index === winnerIndex) continue;
      if (observed[h.index] !== undefined) continue;
      try {
        await parent.abortSubagent(h.subagent_id, "race_lost");
      } catch {
        /* best-effort */
      }
    }
    // Best-effort wait for losers' terminals up to raceLoserGraceMs total.
    const grace = new Promise<void>((resolve) =>
      setTimeout(resolve, raceLoserGraceMs),
    );
    await Promise.race([Promise.allSettled(tagged), grace]);
  } else {
    // No winner ever completed; status will be aggregate-fail.
    await Promise.allSettled(tagged);
  }
  const tasks: SwarmTaskResult[] = handles.map((h) =>
    observed[h.index] ?? {
      index: h.index,
      subagent_id: h.subagent_id,
      status: "cancelled" as const,
      halt_reason: "race_lost",
    },
  );
  const aggStatus = winnerIndex >= 0 ? "completed" : aggregateStatus(tasks);
  const result: SwarmResult = {
    swarm_id,
    topology: "race",
    status: aggStatus,
    tasks,
    duration_ms: Date.now() - startedAt,
  };
  if (winnerIndex >= 0) {
    result.winner_index = winnerIndex;
    const winner = tasks[winnerIndex]!;
    if (winner.summary !== undefined) {
      result.final_summary = winner.summary;
    }
  }
  emit(parent, {
    type: endEventType(aggStatus),
    swarm_id,
    status: aggStatus,
    ...(aggStatus !== "completed" ? { reason: aggStatus } : {}),
    ...(winnerIndex >= 0 ? { winner_index: winnerIndex } : {}),
  });
  return result;
}

function buildJudgePrompt(
  template: string,
  contenders: SwarmTaskResult[],
): string {
  const lines = contenders.map(
    (c) => `${c.index}: ${c.summary ?? "(no summary)"}`,
  );
  return template
    .replace(/\{N\}/g, String(contenders.length))
    .replace(/\{ANSWERS\}/g, lines.join("\n"));
}

function parseJudgeWinner(summary: string | undefined): number {
  if (!summary) return -1;
  const m = /winner:\s*(\d+)/i.exec(summary);
  if (!m) return -1;
  const n = parseInt(m[1]!, 10);
  return Number.isFinite(n) ? n : -1;
}

async function runDebate(
  parent: AgentRuntime,
  args: SwarmArgs,
  swarm_id: string,
  allowNested: boolean,
  startedAt: number,
  judgeTemplate: string,
): Promise<SwarmResult> {
  // Phase 1 — contenders fan-out.
  const handles = await Promise.all(
    args.tasks.map((t, i) => spawnAndTrack(parent, t, i, swarm_id, allowNested)),
  );
  const contenders = await Promise.all(handles.map((h) => h.terminalPromise));
  contenders.sort((a, b) => a.index - b.index);

  // Phase 2 — judge synthesis.
  const judgeSpec = args.judge ?? {};
  const template = judgeSpec.prompt_template ?? judgeTemplate;
  const judgePrompt = buildJudgePrompt(template, contenders);
  const judgeTask: SwarmTaskSpec = {
    prompt: judgePrompt,
    execution_mode: "sync",
    agent_role: judgeSpec.agent_role,
    tool_allowlist: judgeSpec.tool_allowlist,
    permission_mode: judgeSpec.permission_mode,
    permission_rules_patch: judgeSpec.permission_rules_patch,
    system_prompt: judgeSpec.system_prompt,
    model: judgeSpec.model,
    metadata: { ...(judgeSpec.metadata ?? {}), swarm_role: "judge" },
    timeout_ms: judgeSpec.timeout_ms,
    worktree_path: judgeSpec.worktree_path,
  };
  // Judge gets index = tasks.length so it doesn't collide with contenders.
  const judgeIndex = args.tasks.length;
  const judgeHandle = await spawnAndTrack(
    parent,
    judgeTask,
    judgeIndex,
    swarm_id,
    allowNested,
  );
  const judgeResult = await judgeHandle.terminalPromise;

  let winner_index = -1;
  let final_summary: string | undefined;
  if (judgeResult.status === "completed") {
    winner_index = parseJudgeWinner(judgeResult.summary);
    final_summary = judgeResult.summary;
  }
  // Aggregate status: if judge failed, swarm failed. Otherwise completed
  // (parse failure is non-fatal — still useful synthesis).
  const status: SwarmResult["status"] =
    judgeResult.status === "completed" ? "completed" : "failed";

  const tasks: SwarmTaskResult[] = [...contenders, judgeResult];
  const result: SwarmResult = {
    swarm_id,
    topology: "debate",
    status,
    tasks,
    winner_index,
    duration_ms: Date.now() - startedAt,
  };
  if (final_summary !== undefined) result.final_summary = final_summary;
  emit(parent, {
    type: endEventType(status),
    swarm_id,
    status,
    winner_index,
    ...(status !== "completed" ? { reason: status } : {}),
  });
  return result;
}

/**
 * S13 — entry point. The runtime exposes this as `runtime.runSwarm(args)`.
 */
export async function runSwarm(
  parent: AgentRuntime,
  args: SwarmArgs,
): Promise<SwarmResult> {
  validateArgs(args);
  const settings = parent._internals().deps.settings;
  const swarmDefaults = settings?.swarm ?? {
    default_timeout_ms: 600_000,
    race_loser_grace_ms: 5_000,
    allow_nested: false,
    debate_judge_prompt_template: "Given these {N} answers:\n{ANSWERS}\nwinner: 0",
  };
  const swarm_id = args.swarm_id ?? `swarm_${randomUUID()}`;
  const swarmTimeoutMs = args.swarm_timeout_ms ?? swarmDefaults.default_timeout_ms;
  const allowNested = swarmDefaults.allow_nested === true;
  const startedAt = Date.now();

  // Reject nested swarm at the workers' allowlist — caller-supplied lists
  // that include `Swarm` are rejected up-front when allow_nested=false.
  if (!allowNested) {
    for (let i = 0; i < args.tasks.length; i++) {
      const al = args.tasks[i]!.tool_allowlist;
      if (Array.isArray(al) && al.includes("Swarm")) {
        throw new SwarmValidationError(
          "ESWARM_NESTED_FORBIDDEN",
          `ESWARM_NESTED_FORBIDDEN: tasks[${i}].tool_allowlist includes "Swarm" but settings.swarm.allow_nested is false`,
        );
      }
    }
  }

  emit(parent, {
    type: "swarm_started",
    swarm_id,
    topology: args.topology,
    task_count: args.tasks.length,
  });

  // Install an abort listener — when the parent runtime aborts during the
  // swarm, we propagate `aborted` status. The parent's `abort()` cascades
  // to children already in `_subagents`, but a swarm worker spawned BETWEEN
  // abort() and Promise registration still races. Using
  // `registerAbortListener` makes the abort fire deterministically.
  const initiallyAborted =
    parent.isAborted === true;
  if (initiallyAborted) {
    const result: SwarmResult = {
      swarm_id,
      topology: args.topology,
      status: "aborted",
      tasks: [],
      duration_ms: Date.now() - startedAt,
    };
    emit(parent, { type: "swarm_aborted", swarm_id, reason: "parent_abort" });
    return result;
  }

  // Wrap topology body with a swarm-level timeout race so all topologies
  // can `timed_out`. Race topology has a tighter custom path.
  const runBody = async (): Promise<SwarmResult> => {
    if (args.topology === "fan_out") {
      return runFanOut(parent, args, swarm_id, allowNested, startedAt);
    }
    if (args.topology === "sequential") {
      return runSequential(parent, args, swarm_id, allowNested, startedAt);
    }
    if (args.topology === "race") {
      return runRace(
        parent,
        args,
        swarm_id,
        allowNested,
        startedAt,
        swarmTimeoutMs,
        swarmDefaults.race_loser_grace_ms,
      );
    }
    return runDebate(
      parent,
      args,
      swarm_id,
      allowNested,
      startedAt,
      swarmDefaults.debate_judge_prompt_template,
    );
  };

  // For non-race topologies, swarm_timeout fires from the outer race.
  if (args.topology === "race") {
    return runBody();
  }

  let timer: ReturnType<typeof setTimeout> | null = null;
  const timeoutP = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => resolve("timeout"), swarmTimeoutMs);
  });
  // S13 — register a proper abort listener on the parent runtime; fires
  // synchronously inside `runtime.abort()`. Avoids the race window where a
  // worker spawn is in flight (not yet in _subagents) when abort() is called.
  let abortResolve: (() => void) | null = null;
  const abortP = new Promise<"aborted">((resolve) => {
    abortResolve = () => resolve("aborted");
  });
  const unregisterAbort = parent.registerAbortListener(() => {
    abortResolve?.();
  });
  // Opt-8 Item #6 — wrap the body in try/finally so the abort listener
  // (and outer timer) always release even if `runBody()` rejects. Before
  // this guard, an exception from the race leaked the Set entry + timer
  // because unregisterAbort / clearTimeout were inline AFTER the await.
  // Idempotent: clearTimeout on an expired timer is a no-op; Set.delete
  // on a missing key is a no-op.
  try {
    const bodyP = runBody();
    const outcome = await Promise.race([bodyP, timeoutP, abortP]);
    if (outcome === "timeout" || outcome === "aborted") {
      // Force-abort any subagents the body may have left running. Best-effort.
      const handles = parent._internals().subagents;
      for (const [sid, h] of handles.entries()) {
        const md = h.meta.metadata;
        if (md?.swarm_id !== swarm_id) continue;
        if (h.meta.status === "completed" || h.meta.status === "failed" || h.meta.status === "aborted") continue;
        try {
          await parent.abortSubagent(sid, outcome === "timeout" ? "swarm_timeout" : "parent_abort");
        } catch {
          /* */
        }
      }
      // Best-effort: let the body resolve so we capture observed task results.
      let observed: SwarmResult | "timeout" | "aborted" = outcome;
      try {
        observed = await Promise.race([
          bodyP,
          new Promise<"timeout">((resolve) =>
            setTimeout(() => resolve(outcome as "timeout"), 250),
          ),
        ]);
      } catch {
        /* */
      }
      const baseTasks: SwarmTaskResult[] =
        typeof observed === "object" && observed !== null && "tasks" in observed
          ? (observed as SwarmResult).tasks
          : [];
      const result: SwarmResult = {
        swarm_id,
        topology: args.topology,
        status: outcome === "timeout" ? "timed_out" : "aborted",
        tasks: baseTasks,
        duration_ms: Date.now() - startedAt,
      };
      emit(parent, {
        type: outcome === "timeout" ? "swarm_timed_out" : "swarm_aborted",
        swarm_id,
        ...(outcome === "aborted" ? { reason: "parent_abort" } : {}),
      });
      return result;
    }
    return outcome as SwarmResult;
  } finally {
    if (timer) clearTimeout(timer);
    unregisterAbort();
  }
}
