/**
 * Shared construction of the per-turn agent stack — used by both
 * `runPrintTurn` and `runRpcTurn` in main.ts. Before this module the
 * two modes assembled near-parallel 200-line stacks in place, which
 * meant every new dep (S04 bashRegistry, S06 hooks, S07 skills, etc.)
 * had to be added in two places — a reliable source of drift.
 *
 * The stack returned here is shared; the runtime itself + emit wiring
 * stay in each mode's caller because they differ (OutputGuard in print,
 * RpcContext.emitEvent in rpc).
 */

import { join } from "node:path";
import { tmpdir } from "node:os";
import { ToolHost } from "../tool-host.js";
import { registerBuiltinTools } from "../tools/index.js";
import { createRollbackLedger, type RollbackLedger } from "../rollback-ledger.js";
import {
  createBackgroundBashRegistry,
  type BackgroundBashRegistry,
} from "../tools/background-bash-registry.js";
import {
  createSkillRegistry,
  type SkillRegistry,
} from "../skills/registry.js";
import {
  createPermissionManager,
  type PermissionManager,
} from "../permissions/manager.js";
import { createPermissionStorage } from "../permissions/storage.js";
import { parseBashSafety } from "../tools/bash-safety.js";
import { createHooksEngine, runShellCommand as runHookShell, type HooksEngine } from "../hooks/index.js";
import { mergeHooksWithSkills } from "../skills/hooks-merge.js";
import type { AgentRuntime } from "../runtime.js";
import type { Settings, EvaluationContext, PermissionDecision } from "../types.js";

type EventHolder = {
  emit: (event: string, payload: Record<string, unknown>) => void;
};

type PermissionHolder = EventHolder & {
  awaitPrompt: (
    id: string,
    c: EvaluationContext,
    ms: number,
  ) => Promise<PermissionDecision>;
};

export interface AgentStackOpts {
  cwd: string;
  configRoot: string;
  /** Live settings accessor — read at each dispatch point. */
  getSettings: () => Settings;
}

export interface AgentStack {
  toolHost: ToolHost;
  rollbackLedger: RollbackLedger;
  bashRegistry: BackgroundBashRegistry;
  /** Caller wires this to its emit path once the runtime exists. */
  bashEventEmitter: EventHolder;
  skillRegistry: SkillRegistry;
  /** Caller wires this to its emit path once the runtime exists. */
  skillEmitHolder: EventHolder;
  /** Caller late-binds `emit` + `awaitPrompt` once the runtime exists. */
  permissionEventHolder: PermissionHolder;
  permissionManager: PermissionManager;
  hooksEngine: HooksEngine;
  bashController: ReturnType<typeof registerBuiltinTools>["bashController"];
  /** Shared late-bound runtime ref — set by the caller after `new AgentRuntime(...)`. */
  runtimeRef: { runtime: AgentRuntime | null };
}

/**
 * Build the portion of the per-turn stack that is identical across
 * print mode and RPC mode. Caller still:
 *   - resolves the driver
 *   - constructs `AgentRuntime`
 *   - wires emit (OutputGuard vs RpcContext.emitEvent)
 *   - late-binds `skillEmitHolder.emit`, `bashEventEmitter.emit`,
 *     `permissionEventHolder.{emit,awaitPrompt}` to the resulting
 *     runtime/emit pair
 *   - sets `runtimeRef.runtime = runtime`
 */
export async function buildAgentStack(opts: AgentStackOpts): Promise<AgentStack> {
  const { cwd, configRoot, getSettings } = opts;
  const toolHost = new ToolHost();

  // S02 — rollback ledger shared between the edit/write tools and the
  // tool-executor (which replays on a failing test_command).
  const rollbackLedger = createRollbackLedger({
    maxBytesPerFile: getSettings().edit?.max_ledger_bytes_per_file,
  });

  // S04 — background bash registry. `emit` is late-bound via a mutable
  // holder so events fire through the runtime-level emit callback once
  // AgentRuntime is constructed.
  const bashEventEmitter: EventHolder = {
    emit: () => {
      /* no-op until runtime is wired */
    },
  };
  const bashRegistry = createBackgroundBashRegistry({
    maxOutputBytes: getSettings().bash?.max_output_bytes ?? 256 * 1024,
    tempDir: tmpdir(),
    finishedRetentionSec: getSettings().bash?.finished_task_retention_sec ?? 600,
    preserveTempOnKill: getSettings().bash?.preserve_temp_on_kill ?? false,
    killGraceMs: getSettings().bash?.kill_grace_ms ?? 2000,
    emit: (event, payload) => bashEventEmitter.emit(event, payload),
  });

  // S07 — skill registry. Constructed before tool registration so the
  // Skill tool can be registered alongside built-ins.
  const skillEmitHolder: EventHolder = {
    emit: () => {
      /* late-bound to runtime emit */
    },
  };
  const skillRegistry: SkillRegistry = createSkillRegistry({
    configRoot,
    cwd,
    ...(getSettings().skill_settings?.bundled_dir
      ? { bundledDir: getSettings().skill_settings.bundled_dir }
      : {}),
    emit: (event, payload) => skillEmitHolder.emit(event, payload),
  });
  await skillRegistry.reload(cwd);

  // S05 — permissions. Per-runtime manager + storage; awaitPrompt + emit
  // late-bound to the runtime via closures.
  const permissionStorage = createPermissionStorage(join(cwd, ".oni", "permissions.json"));
  const initialLocalRules = await permissionStorage.load();
  const permissionEventHolder: PermissionHolder = {
    emit: () => {
      /* late-bound */
    },
    awaitPrompt: async () => ({
      effect: "deny",
      reason: "runtime-not-ready",
      source: "prompt",
    }),
  };
  const permissionManager = createPermissionManager({
    getSettings,
    writeLocalRule: (r) => permissionStorage.append(r),
    removeLocalRule: (id) => permissionStorage.remove(id),
    readLocalRules: () => initialLocalRules,
    emit: (event, payload) => permissionEventHolder.emit(event, payload),
    registerPendingPrompt: (id, c, ms) => permissionEventHolder.awaitPrompt(id, c, ms),
    bashSafety: (cmd, mode, custom) => parseBashSafety(cmd, mode, custom),
  });

  // Late-bound runtime ref. Declared before `registerBuiltinTools` so
  // plan-mode/task/subagent tools can capture it at registration time.
  const runtimeRef: { runtime: AgentRuntime | null } = { runtime: null };

  const { bashController } = registerBuiltinTools(toolHost, {
    cwd,
    rollbackLedger,
    bashRegistry,
    skillRegistry,
    skillsGetSettings: getSettings,
    skillsEmitDirect: (event, payload) => permissionEventHolder.emit(event, payload),
    planModeRuntime: () => runtimeRef.runtime,
    planModeGetSettings: getSettings,
    tasksRuntime: () => runtimeRef.runtime,
    tasksGetSettings: getSettings,
    subagentRuntime: () => runtimeRef.runtime,
    subagentGetSettings: getSettings,
  });

  // S06 + S07 — hooks engine. getSettings composes base settings with
  // active-skill hook declarations. agent_role read at dispatch time
  // comes from the runtime (late-bound).
  const hooksEngine = createHooksEngine({
    getSettings: () =>
      mergeHooksWithSkills(getSettings(), skillRegistry, {
        cwd: runtimeRef.runtime?.cwd ?? cwd,
        agent_role: runtimeRef.runtime?.agentRole ?? "root",
      }),
    emit: (event, payload) => permissionEventHolder.emit(event, payload),
    emitDirect: (event, payload) => permissionEventHolder.emit(event, payload),
    runShellCommand: runHookShell,
  });

  return {
    toolHost,
    rollbackLedger,
    bashRegistry,
    bashEventEmitter,
    skillRegistry,
    skillEmitHolder,
    permissionEventHolder,
    permissionManager,
    hooksEngine,
    bashController,
    runtimeRef,
  };
}
