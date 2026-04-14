/**
 * Opt-8 Item #7 — swarm + coordinator + scratchpad RPC handler group
 * (S13 + S14). `run_swarm` fan-out/sequential/race/debate, plus
 * coordinator startup and the 4 scratchpad ops + coordinator worker
 * listing. Each handler delegates to the runtime-supplied hook after
 * envelope validation; full semantic validation is owned by the
 * runtime (see subagent/swarm.ts + subagent/coordinator.ts).
 */

import { requireGraphHook, type RpcContext } from "../rpc.js";
import type { CoordinatorArgs, SwarmArgs } from "../../types.js";

export async function runSwarm(
  args: Record<string, unknown>,
  ctx: RpcContext,
): Promise<unknown> {
  requireGraphHook(ctx.onRunSwarm, "run_swarm");
  // Light envelope normalization. The runtime owns full validation.
  const topology = args.topology;
  if (
    topology !== "fan_out" &&
    topology !== "sequential" &&
    topology !== "race" &&
    topology !== "debate"
  ) {
    throw new Error(`invalid topology: ${String(topology)}`);
  }
  if (!Array.isArray(args.tasks)) {
    throw new Error('"tasks" must be an array');
  }
  return ctx.onRunSwarm!(args as unknown as SwarmArgs);
}

export async function startCoordinator(
  args: Record<string, unknown>,
  ctx: RpcContext,
): Promise<unknown> {
  requireGraphHook(ctx.onStartCoordinator, "start_coordinator");
  if (typeof args.brief !== "string" || args.brief.length === 0) {
    throw new Error('"brief" is required');
  }
  if (!Array.isArray(args.workers) || args.workers.length === 0) {
    throw new Error('"workers" must be a non-empty array');
  }
  return ctx.onStartCoordinator!(args as unknown as CoordinatorArgs);
}

export async function scratchpadRead(
  args: Record<string, unknown>,
  ctx: RpcContext,
): Promise<unknown> {
  requireGraphHook(ctx.onScratchpadRead, "scratchpad_read");
  const coordinator_id = typeof args.coordinator_id === "string" ? args.coordinator_id : "";
  if (!coordinator_id) throw new Error('"coordinator_id" is required');
  const payload: { coordinator_id: string; key?: string } = { coordinator_id };
  if (typeof args.key === "string") payload.key = args.key;
  return ctx.onScratchpadRead!(payload);
}

export async function scratchpadWrite(
  args: Record<string, unknown>,
  ctx: RpcContext,
): Promise<unknown> {
  requireGraphHook(ctx.onScratchpadWrite, "scratchpad_write");
  const coordinator_id = typeof args.coordinator_id === "string" ? args.coordinator_id : "";
  const key = typeof args.key === "string" ? args.key : "";
  const value = typeof args.value === "string" ? args.value : "";
  if (!coordinator_id) throw new Error('"coordinator_id" is required');
  if (!key) throw new Error('"key" is required');
  return ctx.onScratchpadWrite!({ coordinator_id, key, value });
}

export async function scratchpadAppend(
  args: Record<string, unknown>,
  ctx: RpcContext,
): Promise<unknown> {
  requireGraphHook(ctx.onScratchpadAppend, "scratchpad_append");
  const coordinator_id = typeof args.coordinator_id === "string" ? args.coordinator_id : "";
  const key = typeof args.key === "string" ? args.key : "";
  const value = typeof args.value === "string" ? args.value : "";
  if (!coordinator_id) throw new Error('"coordinator_id" is required');
  if (!key) throw new Error('"key" is required');
  return ctx.onScratchpadAppend!({ coordinator_id, key, value });
}

export async function scratchpadDelete(
  args: Record<string, unknown>,
  ctx: RpcContext,
): Promise<unknown> {
  requireGraphHook(ctx.onScratchpadDelete, "scratchpad_delete");
  const coordinator_id = typeof args.coordinator_id === "string" ? args.coordinator_id : "";
  const key = typeof args.key === "string" ? args.key : "";
  if (!coordinator_id) throw new Error('"coordinator_id" is required');
  if (!key) throw new Error('"key" is required');
  return ctx.onScratchpadDelete!({ coordinator_id, key });
}

export async function listCoordinatorWorkers(
  args: Record<string, unknown>,
  ctx: RpcContext,
): Promise<unknown> {
  requireGraphHook(ctx.onListCoordinatorWorkers, "list_coordinator_workers");
  const coordinator_id = typeof args.coordinator_id === "string" ? args.coordinator_id : "";
  if (!coordinator_id) throw new Error('"coordinator_id" is required');
  return ctx.onListCoordinatorWorkers!({ coordinator_id });
}
