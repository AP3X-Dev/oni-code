/**
 * Opt-8 Item #7 — permission RPC handler group (S05). Covers
 * mode / rule CRUD + `permission_decide` prompt-resolution. Each
 * handler validates envelope shape + hook presence, then delegates
 * to the runtime-supplied hook on `RpcContext`.
 */

import { requireGraphHook, type RpcContext } from "../rpc.js";
import type { PermissionMode, Rule, RuleSource } from "../../types.js";

const PERMISSION_MODES: PermissionMode[] = ["auto", "interactive", "plan", "deny", "allow"];

export async function setPermissionMode(
  args: Record<string, unknown>,
  ctx: RpcContext,
): Promise<unknown> {
  requireGraphHook(ctx.onSetPermissionMode, "set_permission_mode");
  const mode = args.mode;
  if (typeof mode !== "string" || !(PERMISSION_MODES as string[]).includes(mode)) {
    throw new Error(`invalid permission mode: ${String(mode)}`);
  }
  return ctx.onSetPermissionMode!({ mode: mode as PermissionMode });
}

export async function setPermissionRule(
  args: Record<string, unknown>,
  ctx: RpcContext,
): Promise<unknown> {
  requireGraphHook(ctx.onSetPermissionRule, "set_permission_rule");
  if (typeof args.rule !== "object" || args.rule === null) {
    throw new Error('"rule" is required (object)');
  }
  // Only `local` is writable from RPC (project / user / managed are
  // file-scoped and owned by the respective config loaders).
  const scope = "local" as const;
  return ctx.onSetPermissionRule!({
    rule: args.rule as Omit<Rule, "id" | "source"> & { id?: string },
    scope,
  });
}

export async function deletePermissionRule(
  args: Record<string, unknown>,
  ctx: RpcContext,
): Promise<unknown> {
  requireGraphHook(ctx.onDeletePermissionRule, "delete_permission_rule");
  const rule_id = typeof args.rule_id === "string" ? args.rule_id : "";
  if (!rule_id) throw new Error('"rule_id" is required');
  const scope = "local" as const;
  return ctx.onDeletePermissionRule!({ rule_id, scope });
}

export async function listPermissionRules(
  args: Record<string, unknown>,
  ctx: RpcContext,
): Promise<unknown> {
  requireGraphHook(ctx.onListPermissionRules, "list_permission_rules");
  const scope =
    args.scope === "cli" ||
    args.scope === "local" ||
    args.scope === "project" ||
    args.scope === "user" ||
    args.scope === "managed" ||
    args.scope === "builtin"
      ? (args.scope as RuleSource)
      : undefined;
  return ctx.onListPermissionRules!(scope !== undefined ? { scope } : {});
}

export async function permissionDecide(
  args: Record<string, unknown>,
  ctx: RpcContext,
): Promise<unknown> {
  requireGraphHook(ctx.onPermissionDecide, "permission_decide");
  const prompt_id = typeof args.prompt_id === "string" ? args.prompt_id : "";
  if (!prompt_id) throw new Error('"prompt_id" is required');
  const effect = args.effect;
  if (effect !== "allow" && effect !== "deny" && effect !== "always_allow") {
    throw new Error(`invalid effect: ${String(effect)}`);
  }
  const payload: {
    prompt_id: string;
    effect: "allow" | "deny" | "always_allow";
    reason?: string;
  } = { prompt_id, effect };
  if (typeof args.reason === "string") payload.reason = args.reason;
  return ctx.onPermissionDecide!(payload);
}
