/**
 * Opt-8 Item #7 — MCP RPC handler group, extracted from `modes/rpc.ts`.
 * Covers `mcp_list_servers`, `mcp_list_tools`, `mcp_list_resources`,
 * `mcp_read_resource`, `mcp_list_prompts`, `mcp_get_prompt`, and the
 * Slice D `mcp_elicitation_resolve` continuation. Each handler
 * validates envelope shape + hook presence, then delegates to the
 * runtime-supplied hook on `RpcContext`.
 */

import { requireGraphHook, type RpcContext } from "../rpc.js";

export async function mcpListServers(
  _args: Record<string, unknown>,
  ctx: RpcContext,
): Promise<unknown> {
  requireGraphHook(ctx.onMcpListServers, "mcp_list_servers");
  return ctx.onMcpListServers!();
}

export async function mcpListTools(
  args: Record<string, unknown>,
  ctx: RpcContext,
): Promise<unknown> {
  requireGraphHook(ctx.onMcpListTools, "mcp_list_tools");
  const server = typeof args.server === "string" ? args.server : "";
  if (!server) throw new Error('"server" is required');
  return ctx.onMcpListTools!({ server });
}

export async function mcpListResources(
  args: Record<string, unknown>,
  ctx: RpcContext,
): Promise<unknown> {
  requireGraphHook(ctx.onMcpListResources, "mcp_list_resources");
  const server = typeof args.server === "string" ? args.server : "";
  if (!server) throw new Error('"server" is required');
  return ctx.onMcpListResources!({ server });
}

export async function mcpReadResource(
  args: Record<string, unknown>,
  ctx: RpcContext,
): Promise<unknown> {
  requireGraphHook(ctx.onMcpReadResource, "mcp_read_resource");
  const server = typeof args.server === "string" ? args.server : "";
  const uri = typeof args.uri === "string" ? args.uri : "";
  if (!server) throw new Error('"server" is required');
  if (!uri) throw new Error('"uri" is required');
  return ctx.onMcpReadResource!({ server, uri });
}

export async function mcpListPrompts(
  args: Record<string, unknown>,
  ctx: RpcContext,
): Promise<unknown> {
  requireGraphHook(ctx.onMcpListPrompts, "mcp_list_prompts");
  const server = typeof args.server === "string" ? args.server : "";
  if (!server) throw new Error('"server" is required');
  return ctx.onMcpListPrompts!({ server });
}

export async function mcpGetPrompt(
  args: Record<string, unknown>,
  ctx: RpcContext,
): Promise<unknown> {
  requireGraphHook(ctx.onMcpGetPrompt, "mcp_get_prompt");
  const server = typeof args.server === "string" ? args.server : "";
  const name = typeof args.name === "string" ? args.name : "";
  if (!server) throw new Error('"server" is required');
  if (!name) throw new Error('"name" is required');
  const payload: { server: string; name: string; arguments?: Record<string, unknown> } = {
    server,
    name,
  };
  if (args.arguments && typeof args.arguments === "object") {
    payload.arguments = args.arguments as Record<string, unknown>;
  }
  return ctx.onMcpGetPrompt!(payload);
}

/**
 * Slice D — resolve a previously emitted elicitation prompt. `response`
 * is forwarded verbatim to the server; callers may pass any
 * JSON-serializable value (object, array, string, number, null).
 */
export async function mcpElicitationResolve(
  args: Record<string, unknown>,
  ctx: RpcContext,
): Promise<unknown> {
  requireGraphHook(ctx.onMcpElicitationResolve, "mcp_elicitation_resolve");
  const prompt_id = typeof args.prompt_id === "string" ? args.prompt_id : "";
  if (!prompt_id) throw new Error('"prompt_id" is required');
  return ctx.onMcpElicitationResolve!({ prompt_id, response: args.response });
}
