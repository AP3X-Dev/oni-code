/**
 * S14 — Coordinator Mode. Supervisor pattern over named worker profiles
 * with a sibling-shared scratchpad and auto-background-worker defaults.
 *
 * Architecture:
 *   - Coordinator itself is NOT a child runtime — it is the parent runtime's
 *     view over N workers. `coordinator_id` is just a metadata tag + the
 *     key that binds the Scratchpad to the worker set.
 *   - Workers are dispatched via `runtime.spawnSubagent` per-worker so we
 *     can honor per-worker `auto_background_after_ms` (S12b primitive).
 *     Topology fan_out = parallel; sequential = chained with summary handoff.
 *   - Scratchpad lives on `runtime._scratchpads` keyed by coordinator_id.
 *   - `coordinator_brief` state channel is set before workers spawn so the
 *     system-prompt builder can pick it up on any later turn.
 *
 * PRP deviation (documented in advisor log): the PRP says "dispatch through
 * `runSwarm`". We do NOT — `runSwarm` hard-codes `auto_background_after_ms: null`
 * on its spawn args (swarm orchestrator manages timing itself), so threading
 * S12b auto-background through it would require either extending swarm.ts
 * OR a parallel dispatch path. The parallel dispatch path is ~80 LoC and
 * keeps swarm.ts invariants intact; the runSwarm-extension path would muddle
 * swarm's "orchestrator owns timing" contract. Approved per deviation
 * precedent "Genuine API gap in prior slice surfaced by current work".
 */

import { randomUUID } from "node:crypto";
import type { AgentRuntime } from "../runtime.js";
import type { RpcEvent } from "../modes/rpc.js";
import type {
  CoordinatorArgs,
  CoordinatorResult,
  CoordinatorWorkerResult,
  CoordinatorWorkerSpec,
  Rule,
  SpawnSubagentArgs,
  WorkerProfile,
} from "../types.js";
import { Scratchpad } from "./scratchpad.js";
import {
  CoordinatorProfileError,
  resolveProfileAllowlist,
} from "./coordinator-profiles.js";

export class CoordinatorError extends Error {
  constructor(public readonly code: string, message: string) {
    super(message);
    this.name = "CoordinatorError";
  }
}

function emit(parent: AgentRuntime, event: RpcEvent): void {
  try {
    (parent as unknown as { deps: { emit: (e: RpcEvent) => void } }).deps.emit(event);
  } catch {
    /* best-effort */
  }
}

interface ResolvedWorker {
  index: number;
  spec: CoordinatorWorkerSpec;
  profile: WorkerProfile;
  display_name: string;
  auto_bg_ms: number | null;
  timeout_ms: number | undefined;
  tool_allowlist: string[];
  permission_rules_patch: Rule[];
  system_prompt: string;
  model: string | undefined;
}

/** Build a merged system prompt: profile suffix + coordinator brief. */
function buildSystemPromptForWorker(
  profile: WorkerProfile,
  brief: string,
  existingSystemPrompt: string | undefined,
): string {
  const parts: string[] = [];
  if (existingSystemPrompt) parts.push(existingSystemPrompt);
  if (profile.system_prompt_suffix) parts.push(profile.system_prompt_suffix);
  parts.push(`[Coordinator brief]\n${brief}`);
  return parts.join("\n\n");
}

function resolveWorker(
  parent: AgentRuntime,
  spec: CoordinatorWorkerSpec,
  index: number,
  brief: string,
  profiles: Record<string, WorkerProfile>,
  defaultAutoBg: number | null,
  parentTools: readonly string[],
  allowNestedCoordinators: boolean,
): ResolvedWorker {
  const profile = profiles[spec.profile];
  if (!profile) {
    throw new CoordinatorError(
      "ECOORDINATOR_PROFILE_UNKNOWN",
      `ECOORDINATOR_PROFILE_UNKNOWN: no profile named "${spec.profile}"`,
    );
  }
  // Shape validation — just name + structure. Tool intersection happens
  // below (profile declares superset; runtime intersects with live tools).
  if (!profile.name) {
    throw new CoordinatorError(
      "ECOORDINATOR_PROFILE_INVALID",
      `ECOORDINATOR_PROFILE_INVALID: profile "${spec.profile}" missing name`,
    );
  }

  // Nested-coordinator gate — profile or per-call grant of StartCoordinator
  // is forbidden when settings.coordinator.allow_nested_coordinators is false.
  if (!allowNestedCoordinators) {
    const combined = new Set<string>([
      ...(profile.tool_allowlist ?? []),
      ...(spec.tool_allowlist ?? []),
    ]);
    if (combined.has("StartCoordinator")) {
      throw new CoordinatorError(
        "ECOORDINATOR_NESTED_FORBIDDEN",
        `ECOORDINATOR_NESTED_FORBIDDEN: worker profile "${profile.name}" grants StartCoordinator; set settings.coordinator.allow_nested_coordinators = true to opt in`,
      );
    }
  }

  // Auto-bg precedence: per-call > profile > coordinator default.
  const autoBg: number | null =
    spec.auto_background_after_ms === null
      ? null
      : typeof spec.auto_background_after_ms === "number"
        ? spec.auto_background_after_ms
        : profile.auto_background_after_ms === null
          ? null
          : typeof profile.auto_background_after_ms === "number"
            ? profile.auto_background_after_ms
            : defaultAutoBg;

  // Allowlist precedence: per-call > profile. Per-call MUST be a subset of
  // the profile's set (narrowing) — caller-supplied allowlist can never
  // widen the profile's declared scope.
  const profileAllow = resolveProfileAllowlist(profile, parentTools);
  let effectiveAllow: string[];
  if (spec.tool_allowlist) {
    const profileSet = new Set(profileAllow);
    for (const t of spec.tool_allowlist) {
      if (!profileSet.has(t)) {
        throw new CoordinatorError(
          "ECOORDINATOR_PROFILE_ESCALATION",
          `ECOORDINATOR_PROFILE_ESCALATION: workers[${index}] per-call tool "${t}" not in profile "${profile.name}" allowlist`,
        );
      }
    }
    effectiveAllow = [...spec.tool_allowlist];
  } else {
    effectiveAllow = profileAllow;
  }

  // Permission rules: profile patch + per-call patch. Both narrowing-only;
  // widening is rejected by `PermissionManager.fork` at spawn time. Here we
  // do shape-level gatekeeping: reject obvious allow-widening patches that
  // set `effect: "allow"` on tools the parent did not already allow. The
  // runtime's PM.fork does the authoritative check; this is belt-and-suspenders
  // to match PRP SC-9 at the coordinator layer.
  const rulesPatch: Rule[] = [
    ...(profile.permission_rules_patch ?? []),
    ...(spec.permission_rules_patch ?? []),
  ];
  for (const rule of rulesPatch) {
    if ((rule as unknown as { effect?: string }).effect === "allow") {
      const parentRules: Rule[] =
        ((parent as unknown as { deps: { settings?: { permissions?: { rules?: Rule[] } } } }).deps
          .settings?.permissions?.rules ?? []) as Rule[];
      const parentAllows = parentRules.some(
        (r) => (r as unknown as { effect?: string }).effect === "allow"
          && JSON.stringify((r as unknown as { tool?: unknown }).tool) === JSON.stringify((rule as unknown as { tool?: unknown }).tool),
      );
      if (!parentAllows) {
        throw new CoordinatorError(
          "EPERMISSION_ESCALATION",
          `EPERMISSION_ESCALATION: workers[${index}] permission_rules_patch widens parent (allow added for ${String((rule as unknown as { tool?: unknown }).tool)})`,
        );
      }
    }
  }

  const display_name = spec.name ?? `${profile.name}_${index}`;
  const timeoutMs = profile.default_timeout_ms;
  const system_prompt = buildSystemPromptForWorker(profile, brief, undefined);
  const model = spec.model ?? profile.model;

  return {
    index,
    spec,
    profile,
    display_name,
    auto_bg_ms: autoBg,
    timeout_ms: timeoutMs,
    tool_allowlist: effectiveAllow,
    permission_rules_patch: rulesPatch,
    system_prompt,
    model,
  };
}

function buildSpawnArgs(
  worker: ResolvedWorker,
  coordinator_id: string,
): SpawnSubagentArgs {
  const metadata: Record<string, unknown> = {
    ...(worker.spec.metadata ?? {}),
    coordinator_id,
    worker_profile: worker.profile.name,
    worker_index: worker.index,
    worker_display_name: worker.display_name,
  };
  const args: SpawnSubagentArgs = {
    prompt: worker.spec.prompt,
    // Coordinator uses sync execution so S12b auto_background_after_ms is
    // a live race leg; on auto-bg, spawnSubagent returns {status:"backgrounded"}
    // and the worker keeps running in _subagents.
    execution_mode: "sync",
    system_prompt: worker.system_prompt,
    tool_allowlist: worker.tool_allowlist,
    permission_rules_patch: worker.permission_rules_patch,
    auto_background_after_ms: worker.auto_bg_ms,
    metadata,
    agent_role: "subagent",
  };
  if (worker.timeout_ms !== undefined) args.timeout_ms = worker.timeout_ms;
  if (worker.spec.worktree_path !== undefined) {
    args.worktree_path = worker.spec.worktree_path;
    args.execution_mode = "worktree";
  }
  if (worker.model !== undefined) args.model = worker.model;
  return args;
}

/**
 * S14 — entry point. Exposed on `AgentRuntime` as `runtime.startCoordinator`.
 */
export async function startCoordinator(
  parent: AgentRuntime,
  args: CoordinatorArgs,
): Promise<CoordinatorResult> {
  // --- Validation ---------------------------------------------------------
  if (!args || typeof args.brief !== "string") {
    throw new CoordinatorError(
      "ECOORDINATOR_INVALID_BRIEF",
      "ECOORDINATOR_INVALID_BRIEF: brief must be a string",
    );
  }
  if (!Array.isArray(args.workers) || args.workers.length === 0) {
    throw new CoordinatorError(
      "ECOORDINATOR_NO_WORKERS",
      "ECOORDINATOR_NO_WORKERS: at least one worker is required",
    );
  }

  const settings = (parent as unknown as { deps: { settings?: import("../types.js").Settings } })
    .deps.settings;
  const coordSettings = settings?.coordinator;
  if (!coordSettings) {
    throw new CoordinatorError(
      "ECOORDINATOR_DISABLED",
      "ECOORDINATOR_DISABLED: settings.coordinator is missing",
    );
  }
  const profiles = coordSettings.worker_profiles ?? {};
  const parentTools =
    ((parent as unknown as { deps: { listParentTools?: () => readonly string[] } }).deps.listParentTools?.()
      ?? []);
  // Scratchpad tools are coordinator-injected at the subagent-factory
  // layer, so they're not in `listParentTools()` but workers CAN call
  // them. Include them in the effective tool set for profile resolution
  // AND as synthetic "live tools" for spawn-time allowlist validation
  // (done by splicing the scratchpad names into spawnArgs.tool_allowlist
  // — the runtime will then subset-check against parentTools + scratchpad
  // tools via a coordinator-specific override).
  const SCRATCHPAD_TOOLS = [
    "ScratchpadRead",
    "ScratchpadWrite",
    "ScratchpadAppend",
    "ScratchpadDelete",
  ];
  const effectiveParentTools: string[] = [...parentTools, ...SCRATCHPAD_TOOLS];

  // Resolve all workers up-front — fail-fast so no partial spawns.
  const resolved: ResolvedWorker[] = [];
  for (let i = 0; i < args.workers.length; i++) {
    try {
      resolved.push(
        resolveWorker(
          parent,
          args.workers[i]!,
          i,
          args.brief,
          profiles,
          coordSettings.default_auto_background_after_ms ?? null,
          effectiveParentTools,
          coordSettings.allow_nested_coordinators === true,
        ),
      );
    } catch (e) {
      // Rethrow unchanged — the specific error code is the contract.
      if (e instanceof CoordinatorProfileError || e instanceof CoordinatorError) {
        throw e;
      }
      throw e;
    }
  }

  const coordinator_id = args.coordinator_id ?? `coord_${randomUUID()}`;
  const topology: "fan_out" | "sequential" = args.topology ?? "fan_out";
  const continueOnError = args.continue_on_error === true;
  const coordTimeoutMs =
    args.coordinator_timeout_ms ?? coordSettings.default_timeout_ms ?? 900_000;
  const startedAt = Date.now();

  // --- Scratchpad setup ---------------------------------------------------
  const runtimeInternals = parent as unknown as {
    _scratchpads: Map<string, Scratchpad>;
    _coordinators: Map<string, { workers: CoordinatorWorkerResult[]; topology: "fan_out" | "sequential"; status: CoordinatorResult["status"] }>;
    _setCoordinatorBrief?: (brief: string | null) => void;
  };
  if (!runtimeInternals._scratchpads) runtimeInternals._scratchpads = new Map();
  if (!runtimeInternals._coordinators) runtimeInternals._coordinators = new Map();
  const sp = new Scratchpad({
    coordinator_id,
    max_bytes: coordSettings.scratchpad_max_bytes ?? 256 * 1024,
    max_keys: coordSettings.scratchpad_max_keys ?? 128,
  });
  if (args.scratchpad_init) {
    for (const [k, v] of Object.entries(args.scratchpad_init)) {
      sp.write(k, v);
    }
  }
  runtimeInternals._scratchpads.set(coordinator_id, sp);
  runtimeInternals._setCoordinatorBrief?.(args.brief);

  const workerResults: CoordinatorWorkerResult[] = resolved.map((w) => ({
    index: w.index,
    profile: w.profile.name,
    subagent_id: "",
    status: "aborted" as CoordinatorWorkerResult["status"],
  }));
  runtimeInternals._coordinators.set(coordinator_id, {
    workers: workerResults,
    topology,
    status: "aborted",
  });

  emit(parent, {
    type: "coordinator_started",
    coordinator_id,
    topology,
    worker_count: resolved.length,
    profiles: resolved.map((w) => w.profile.name),
  });

  // --- Abort listener -----------------------------------------------------
  let aborted = false;
  const unregisterAbort = (parent as unknown as {
    registerAbortListener: (fn: () => void) => () => void;
  }).registerAbortListener(() => {
    aborted = true;
  });

  // Also a hard coordinator timeout
  let timedOut = false;
  const timeoutHandle = setTimeout(() => {
    timedOut = true;
    try { parent.abort(); } catch { /* */ }
  }, coordTimeoutMs);

  // --- Helper: spawn one worker and map to CoordinatorWorkerResult --------
  async function spawnWorker(w: ResolvedWorker): Promise<CoordinatorWorkerResult> {
    if (aborted || timedOut) {
      return {
        index: w.index,
        profile: w.profile.name,
        subagent_id: "",
        status: "cancelled",
        halt_reason: timedOut ? "coordinator_timeout" : "parent_abort",
      };
    }
    const spawnArgs = buildSpawnArgs(w, coordinator_id);
    const spawnRes = await parent.spawnSubagent(spawnArgs);
    // Update result slot with the spawned id immediately so concurrent
    // readers via listCoordinatorWorkers see accurate state.
    workerResults[w.index]!.subagent_id = spawnRes.subagent_id;
    let finalStatus: CoordinatorWorkerResult["status"];
    let halt_reason: string | undefined;
    let summary: string | undefined;
    if (spawnRes.status === "backgrounded") {
      // S12b auto-background fired — worker keeps running; coordinator counts
      // it as terminal-for-aggregation. Emit a coordinator-level event so
      // consumers can surface it distinctly from a native terminal.
      emit(parent, {
        type: "coordinator_worker_backgrounded",
        coordinator_id,
        worker_index: w.index,
        subagent_id: spawnRes.subagent_id,
        profile: w.profile.name,
      });
      finalStatus = "backgrounded";
    } else if (spawnRes.status === "running") {
      // Async path (shouldn't hit for coordinator's sync spawn) — await.
      try {
        const waitRes = await parent.waitSubagent({
          subagent_id: spawnRes.subagent_id,
          timeout_ms: w.timeout_ms ?? coordTimeoutMs,
        });
        finalStatus = waitRes.status as CoordinatorWorkerResult["status"];
        if (waitRes.halt_reason !== undefined) halt_reason = waitRes.halt_reason;
        if (waitRes.handle.summary !== undefined) summary = waitRes.handle.summary;
      } catch (e) {
        finalStatus = "failed";
        halt_reason = (e as Error).message;
      }
    } else {
      finalStatus = spawnRes.status;
      if (spawnRes.halt_reason !== undefined) halt_reason = spawnRes.halt_reason;
      if (spawnRes.summary !== undefined) summary = spawnRes.summary;
    }
    const result: CoordinatorWorkerResult = {
      index: w.index,
      profile: w.profile.name,
      subagent_id: spawnRes.subagent_id,
      status: finalStatus,
    };
    if (halt_reason !== undefined) result.halt_reason = halt_reason;
    if (summary !== undefined) result.summary = summary;
    return result;
  }

  // --- Topology body ------------------------------------------------------
  try {
    if (topology === "fan_out") {
      const settled = await Promise.all(resolved.map((w) => spawnWorker(w)));
      for (const s of settled) workerResults[s.index] = s;
    } else {
      // sequential with summary handoff
      let priorSummary: string | undefined;
      for (const w of resolved) {
        if (aborted || timedOut) {
          workerResults[w.index] = {
            index: w.index,
            profile: w.profile.name,
            subagent_id: "",
            status: "cancelled",
            halt_reason: timedOut ? "coordinator_timeout" : "parent_abort",
          };
          continue;
        }
        // Append prior summary to the prompt.
        if (priorSummary !== undefined) {
          w.spec = {
            ...w.spec,
            prompt: `${w.spec.prompt}\n\n[Prior worker summary: ${priorSummary}]`,
          };
        }
        const r = await spawnWorker(w);
        workerResults[w.index] = r;
        if (r.summary !== undefined) priorSummary = r.summary;
        if (r.status !== "completed" && r.status !== "backgrounded" && !continueOnError) {
          break;
        }
      }
    }
  } finally {
    clearTimeout(timeoutHandle);
    unregisterAbort();
  }

  // --- Aggregate status ---------------------------------------------------
  // Prefer `parent.isAborted` as authoritative signal — the abort listener
  // captures `aborted` via closure, but the runtime's own abort state is
  // the source of truth. `timedOut` is coordinator-local and trips before
  // parent.abort() cascades, so it takes precedence.
  const parentAborted =
    (parent as unknown as { isAborted: boolean }).isAborted === true;
  let status: CoordinatorResult["status"];
  if (timedOut) status = "timed_out";
  else if (aborted || parentAborted) status = "aborted";
  else if (workerResults.every((r) => r.status === "aborted" || r.status === "cancelled"))
    status = "aborted";
  else if (workerResults.some((r) => r.status === "failed")) status = "failed";
  else if (workerResults.some((r) => r.status === "aborted" || r.status === "cancelled"))
    status = "failed";
  else status = "completed";

  // --- Scratchpad snapshot before (optional) retention clearing -----------
  const scratchpad_final = sp.snapshot();

  // Clear brief on terminal (state-channel lifecycle — PRP §Scope 6).
  runtimeInternals._setCoordinatorBrief?.(null);

  const coordMeta = runtimeInternals._coordinators.get(coordinator_id);
  if (coordMeta) coordMeta.status = status;

  const endType =
    status === "completed"
      ? "coordinator_completed"
      : status === "timed_out"
        ? "coordinator_timed_out"
        : status === "aborted"
          ? "coordinator_aborted"
          : "coordinator_failed";
  emit(parent, {
    type: endType,
    coordinator_id,
    status,
    ...(status !== "completed" ? { reason: status } : {}),
  });

  return {
    coordinator_id,
    status,
    workers: workerResults,
    scratchpad_final,
    duration_ms: Date.now() - startedAt,
  };
}
