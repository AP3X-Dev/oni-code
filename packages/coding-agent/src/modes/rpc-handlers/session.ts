/**
 * Opt-8 Item #7 — session-scope + model + toggle RPC handler group.
 * Unlike the earlier groups that delegated to `ctx.onXxx` hooks, most
 * of these read / mutate `RpcContext` fields directly
 * (`currentSessionId`, `currentModel`, `currentThinking`,
 * `autoCompaction`, `autoRetry`) and emit `state_change` events via
 * `ctx.emitEvent`. That coupling is intentional — the values are
 * RPC-owned state, not runtime state.
 *
 * `get_commands` deliberately stays in `rpc.ts` because it iterates
 * the full handler map.
 */

import type { RpcContext } from "../rpc.js";
import type { ThinkingLevel } from "../../types.js";

const THINKING_LEVELS: ThinkingLevel[] = ["off", "minimal", "low", "medium", "high", "xhigh"];

// ---- session index queries ----

export async function listSessions(
  _args: Record<string, unknown>,
  ctx: RpcContext,
): Promise<unknown> {
  return ctx.sessionStore.list();
}

export async function getState(
  _args: Record<string, unknown>,
  ctx: RpcContext,
): Promise<unknown> {
  if (!ctx.currentSessionId) return null;
  return ctx.sessionStore.get(ctx.currentSessionId);
}

export async function getMessages(
  _args: Record<string, unknown>,
  ctx: RpcContext,
): Promise<unknown> {
  if (!ctx.currentSessionId) return [];
  return ctx.sessionStore.entries(ctx.currentSessionId);
}

export async function getSessionStats(
  _args: Record<string, unknown>,
  ctx: RpcContext,
): Promise<unknown> {
  if (!ctx.currentSessionId) return null;
  const meta = ctx.sessionStore.get(ctx.currentSessionId);
  if (!meta) return null;
  const entries = ctx.sessionStore.entries(ctx.currentSessionId);
  return {
    id: meta.id,
    name: meta.name,
    message_count: meta.message_count,
    entry_count: entries.length,
    created_at: meta.created_at,
    updated_at: meta.updated_at,
    model: meta.model,
  };
}

export async function getForkEntries(
  _args: Record<string, unknown>,
  ctx: RpcContext,
): Promise<unknown> {
  if (!ctx.currentSessionId) return [];
  // Forkable entries = every message/compaction/label entry on the current thread.
  return ctx.sessionStore
    .entries(ctx.currentSessionId)
    .filter((e) => e.kind === "message" || e.kind === "compaction" || e.kind === "label");
}

// ---- session mutation ----

export async function newSession(
  args: Record<string, unknown>,
  ctx: RpcContext,
): Promise<unknown> {
  const cwd = typeof args.cwd === "string" ? args.cwd : process.cwd();
  const model = ctx.currentModel ? `${ctx.currentModel.provider}/${ctx.currentModel.id}` : "unset";
  const firstUserMessage = typeof args.firstUserMessage === "string" ? args.firstUserMessage : undefined;
  const meta = ctx.sessionStore.create({
    cwd,
    model,
    ...(firstUserMessage !== undefined ? { firstUserMessage } : {}),
  });
  ctx.currentSessionId = meta.id;
  ctx.onSessionChange?.(meta.id);
  return meta;
}

export async function switchSession(
  args: Record<string, unknown>,
  ctx: RpcContext,
): Promise<unknown> {
  const id = String(args.session_id ?? "");
  const meta = ctx.sessionStore.get(id);
  if (!meta) throw new Error(`session "${id}" not found`);
  ctx.currentSessionId = id;
  ctx.onSessionChange?.(id);
  return meta;
}

export async function setSessionName(
  args: Record<string, unknown>,
  ctx: RpcContext,
): Promise<unknown> {
  if (!ctx.currentSessionId) throw new Error("no active session");
  const name = String(args.name ?? "").trim();
  if (!name) throw new Error('"name" is required');
  return ctx.sessionStore.update(ctx.currentSessionId, { name });
}

// ---- model / thinking ----

export async function getAvailableModels(
  _args: Record<string, unknown>,
  ctx: RpcContext,
): Promise<unknown> {
  return ctx.modelRegistry;
}

export async function setModel(
  args: Record<string, unknown>,
  ctx: RpcContext,
): Promise<unknown> {
  const provider = typeof args.provider === "string" ? args.provider : undefined;
  const modelId = typeof args.model_id === "string" ? args.model_id : undefined;
  if (!provider || !modelId) throw new Error('"provider" and "model_id" are required');
  const match = ctx.modelRegistry.find((m) => m.provider === provider && m.id === modelId);
  if (!match) throw new Error(`unknown model: ${provider}/${modelId}`);
  ctx.currentModel = { provider, id: modelId };
  ctx.emitEvent?.({ type: "state_change", field: "model", value: `${provider}/${modelId}` });
  return { provider, id: modelId };
}

export async function setThinkingLevel(
  args: Record<string, unknown>,
  ctx: RpcContext,
): Promise<unknown> {
  const level = args.level;
  if (typeof level !== "string" || !(THINKING_LEVELS as string[]).includes(level)) {
    throw new Error(`invalid thinking level: ${String(level)}`);
  }
  ctx.currentThinking = level as ThinkingLevel;
  ctx.emitEvent?.({ type: "state_change", field: "thinking_level", value: level });
  return level;
}

// ---- toggles ----

export async function setAutoCompaction(
  args: Record<string, unknown>,
  ctx: RpcContext,
): Promise<unknown> {
  ctx.autoCompaction = Boolean(args.enabled);
  ctx.emitEvent?.({ type: "state_change", field: "auto_compaction", value: ctx.autoCompaction });
  return ctx.autoCompaction;
}

export async function setAutoRetry(
  args: Record<string, unknown>,
  ctx: RpcContext,
): Promise<unknown> {
  ctx.autoRetry = Boolean(args.enabled);
  ctx.emitEvent?.({ type: "state_change", field: "auto_retry", value: ctx.autoRetry });
  return ctx.autoRetry;
}

// ---- tree ops ----

export async function fork(
  args: Record<string, unknown>,
  ctx: RpcContext,
): Promise<unknown> {
  const sessionId = String(args.session_id ?? ctx.currentSessionId ?? "");
  const entryId = String(args.entry_id ?? "");
  if (!sessionId || !entryId) throw new Error('"session_id" and "entry_id" required');
  const result = ctx.sessionStore.branch(sessionId, entryId);
  ctx.currentSessionId = result.new_thread_id;
  ctx.onSessionChange?.(result.new_thread_id);
  return { new_thread_id: result.new_thread_id };
}
