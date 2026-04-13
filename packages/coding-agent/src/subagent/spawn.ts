/**
 * S12-minimal — subagent spawn module. Pure validation + construction of a
 * subagent's AgentRuntime using the T3s fork helpers and T2s lineage CTE.
 *
 * Exports:
 *   - `validatePermissionNarrowing` — narrow-only check on permission_mode.
 *   - `validateToolAllowlist` — allowlist must be subset of parent's live tools.
 *   - `computeDefaultAllowlist` — strip_tools_by_default applied to parent's set.
 *   - `validateCaps` — enforce max_concurrent_direct + max_lineage_depth.
 *   - `spawnSubagentRuntime` — the full spawn pipeline; used by
 *     `AgentRuntime.spawnSubagent` (T6m). Kept module-local so the runtime
 *     surface is a thin re-export.
 *
 * Validation helpers are pure functions (no side effects) so T4m unit tests
 * can exercise them without the full graph/runtime stack. The full pipeline
 * is exercised by T6m + T10m.
 */

import { randomUUID } from "node:crypto";
import type {
  PermissionMode,
  Rule,
  Settings,
  SpawnSubagentArgs,
  SubagentExecutionMode,
  SubagentHandle as SubagentHandleMeta,
  SubagentStatus,
} from "../types.js";

/** Strictness order: allow < auto < interactive < plan < deny. Copy of PM table. */
const MODE_RANK: Record<PermissionMode, number> = {
  allow: 0,
  auto: 1,
  interactive: 2,
  plan: 3,
  deny: 4,
};

export class SpawnValidationError extends Error {
  constructor(
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "SpawnValidationError";
  }
}

/**
 * SC 5 — permission mode must be equal-or-stricter than the parent's.
 * Throws `EPERMISSION_ESCALATION` on widening. The PermissionManager.fork
 * path does the same check; we duplicate it at spawn time so the spawn
 * tool returns the error code WITHOUT creating any SessionEntries or
 * partial state.
 */
export function validatePermissionNarrowing(
  parentMode: PermissionMode,
  requestedMode: PermissionMode | undefined,
): void {
  if (requestedMode === undefined) return;
  if (MODE_RANK[requestedMode] < MODE_RANK[parentMode]) {
    throw new SpawnValidationError(
      "EPERMISSION_ESCALATION",
      `EPERMISSION_ESCALATION: subagent mode "${requestedMode}" widens parent "${parentMode}"`,
    );
  }
}

/**
 * SC 4 — an explicit tool_allowlist must be a subset of the parent's
 * live tool set. Spawning with a tool the parent does not have returns
 * `EAGENT_TOOLS_ESCALATION`.
 */
export function validateToolAllowlist(
  parentTools: readonly string[],
  requested: readonly string[] | undefined,
): void {
  if (!requested) return;
  const parentSet = new Set(parentTools);
  for (const t of requested) {
    if (!parentSet.has(t)) {
      throw new SpawnValidationError(
        "EAGENT_TOOLS_ESCALATION",
        `EAGENT_TOOLS_ESCALATION: subagent requested tool "${t}" not in parent allowlist`,
      );
    }
  }
}

/**
 * Default narrowing applied when caller omits `tool_allowlist`: parent set
 * minus `settings.subagent.strip_tools_by_default`.
 */
export function computeDefaultAllowlist(
  parentTools: readonly string[],
  stripDefaults: readonly string[],
): string[] {
  const strip = new Set(stripDefaults);
  return parentTools.filter((t) => !strip.has(t));
}

export type CapsCheckInput = {
  currentDirectChildren: number;
  maxConcurrentDirect: number;
  currentLineageDepth: number;
  maxLineageDepth: number;
};

/**
 * SC 10 + depth cap — enforce both caps. Direct-cap returns
 * `ESUBAGENT_CAP`; depth returns `ESUBAGENT_DEPTH`.
 */
export function validateCaps(input: CapsCheckInput): void {
  if (input.currentDirectChildren >= input.maxConcurrentDirect) {
    throw new SpawnValidationError(
      "ESUBAGENT_CAP",
      `ESUBAGENT_CAP: concurrent direct children cap ${input.maxConcurrentDirect} reached`,
    );
  }
  // Depth: parent is already at `currentLineageDepth`; spawning adds +1.
  if (input.currentLineageDepth + 1 > input.maxLineageDepth) {
    throw new SpawnValidationError(
      "ESUBAGENT_DEPTH",
      `ESUBAGENT_DEPTH: lineage depth ${input.currentLineageDepth + 1} exceeds cap ${input.maxLineageDepth}`,
    );
  }
}

/**
 * SC 6 — execution_mode gate. Only "sync" is supported in S12-minimal; the
 * other two are deferred. Kept as a standalone check so the spawn tool can
 * emit a stable error code without touching runtime state.
 */
export function validateExecutionMode(mode: SubagentExecutionMode | undefined): SubagentExecutionMode {
  const requested = mode ?? "sync";
  if (requested === "sync") return "sync";
  if (requested === "async") {
    throw new SpawnValidationError(
      "ENOT_IMPLEMENTED_YET",
      'ENOT_IMPLEMENTED_YET: execution_mode: "async" is deferred to S12-extended',
    );
  }
  if (requested === "worktree") {
    throw new SpawnValidationError(
      "ENOT_IMPLEMENTED_YET",
      'ENOT_IMPLEMENTED_YET: execution_mode: "worktree" is deferred to S12b',
    );
  }
  throw new SpawnValidationError(
    "EINVALID_EXECUTION_MODE",
    `EINVALID_EXECUTION_MODE: "${requested as string}"`,
  );
}

/**
 * Build the subagent Settings snapshot from the parent's Settings + caller
 * overrides. Preserves every other field verbatim so subagent runtimes see
 * the same skills/edit/bash/... config as the parent. Applies
 * `permission_mode` + `permission_rules_patch` overrides if provided.
 */
export function buildSubagentSettings(
  parentSettings: Settings,
  args: SpawnSubagentArgs,
): Settings {
  // Deep-ish clone of permissions so the subagent's PM doesn't mutate parent.
  const parentPerms = parentSettings.permissions ?? {
    mode: "interactive",
    rules: [],
  };
  const targetMode: PermissionMode = args.permission_mode ?? parentPerms.mode ?? "interactive";
  const parentRules: Rule[] = Array.isArray(parentPerms.rules) ? [...parentPerms.rules] : [];
  return {
    ...parentSettings,
    permissions: {
      ...parentPerms,
      mode: targetMode,
      // Parent's rules stay in the child Settings only for bucket seeding; PM.fork
      // handles inheritance explicitly (and strips the duplicate re-seed in
      // its shim). Patch rules get installed at "spawn" source inside PM.fork.
      rules: parentRules,
    },
  };
}

/**
 * Initial SubagentHandle metadata. Status starts as "running"; callers
 * transition to terminal states via `handle.markTerminal`.
 */
export function buildHandleMeta(args: {
  subagent_id: string;
  subagent_thread_id: string;
  parent_agent_id: string;
  parent_thread_id: string;
  agent_role: "subagent" | "coordinator";
  execution_mode: SubagentExecutionMode;
  status?: SubagentStatus;
  metadata?: Record<string, unknown>;
  task_id?: string;
}): SubagentHandleMeta {
  const now = new Date().toISOString();
  const meta: SubagentHandleMeta = {
    subagent_id: args.subagent_id,
    subagent_thread_id: args.subagent_thread_id,
    agent_role: args.agent_role,
    parent_agent_id: args.parent_agent_id,
    parent_thread_id: args.parent_thread_id,
    execution_mode: args.execution_mode,
    status: args.status ?? "running",
    started_at: now,
    metadata: args.metadata ?? {},
  };
  if (args.task_id !== undefined) meta.task_id = args.task_id;
  return meta;
}

/**
 * S12-minimal — fully-validated spawn request. Assembled by the runtime's
 * `spawnSubagent` method and handed to the injected `subagentFactory` so
 * main.ts (or a test harness) can construct the child runtime.
 */
export type SubagentSpawnRequest = {
  subagent_id: string;
  subagent_thread_id: string;
  parent_agent_id: string;
  parent_thread_id: string;
  agent_role: "subagent" | "coordinator";
  execution_mode: SubagentExecutionMode;
  /** Narrowed Settings snapshot for the child runtime. */
  settings: Settings;
  /**
   * Effective tool allowlist (either user-supplied or computed defaults).
   * The factory uses this to scope the child's ToolHost.
   */
  tool_allowlist: string[];
  /** Parent's rules_patch installed at "spawn" source precedence. */
  permission_rules_patch: Rule[];
  /** Target permission mode (narrowed; validated by caller). */
  permission_mode: PermissionMode;
  /** Parent-supplied initial prompt text for the subagent's first turn. */
  prompt: string;
  /** Optional system-prompt override for the subagent. */
  system_prompt?: string;
  /** Optional model override (falls through to parent's default when unset). */
  model?: string;
  /** Caller metadata pass-through (surfaced on the handle). */
  metadata?: Record<string, unknown>;
  task_id?: string;
  /** Bridge callback to re-emit the subagent's events on the parent runtime. */
  parentEmit: (event: import("../modes/rpc.js").RpcEvent) => void;
  /**
   * Called by the factory when the subagent runtime reaches a terminal
   * state. The runtime surface uses this to transition the handle and
   * resolve the sync-mode terminal promise.
   */
  onTerminal: (status: "completed" | "failed" | "aborted", halt_reason?: string, summary?: string) => void;
  /** Timeout ms. Falls back to settings.subagent.default_timeout_ms. */
  timeout_ms: number;
};

/**
 * Result of the injected factory. The runtime surface stores `runtime` in
 * `_subagents`; `cleanup` is called on the handle's terminal transition
 * (also on parent abort). `runPromise` resolves when the subagent's turn
 * loop completes — sync-mode spawns await this.
 */
export type SubagentFactoryResult = {
  runtime: import("../runtime.js").AgentRuntime;
  cleanup: () => void | Promise<void>;
  /**
   * Resolves to the terminal status + summary when the subagent completes.
   * The factory is responsible for starting the first turn and resolving
   * this promise when the subagent's runtime reaches turn_end / halt /
   * abort. The runtime surface awaits it in sync mode.
   */
  runPromise: Promise<{
    status: "completed" | "failed" | "aborted";
    halt_reason?: string;
    summary?: string;
  }>;
};

/** Generate canonical ids for a new spawn. Separate for test determinism. */
export function newSpawnIds(
  ids?: { subagent_id?: string; subagent_thread_id?: string },
): { subagent_id: string; subagent_thread_id: string } {
  return {
    subagent_id: ids?.subagent_id ?? randomUUID(),
    subagent_thread_id: ids?.subagent_thread_id ?? randomUUID(),
  };
}
