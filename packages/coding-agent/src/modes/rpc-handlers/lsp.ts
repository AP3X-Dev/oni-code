/**
 * Opt-8 Item #7 — LSP RPC handler group (S15). Covers goto-definition,
 * find-references, hover, workspace-symbols, list-servers, and
 * shutdown-server. Each handler validates envelope shape + hook
 * presence, then delegates to the runtime-supplied hook.
 */

import { requireGraphHook, type RpcContext } from "../rpc.js";

export async function lspGotoDefinition(
  args: Record<string, unknown>,
  ctx: RpcContext,
): Promise<unknown> {
  requireGraphHook(ctx.onLspGotoDefinition, "lsp_goto_definition");
  const file = typeof args.file === "string" ? args.file : "";
  const line = typeof args.line === "number" ? args.line : NaN;
  const column = typeof args.column === "number" ? args.column : NaN;
  if (!file || !Number.isFinite(line) || !Number.isFinite(column)) {
    throw new Error('"file", "line", and "column" are required');
  }
  return ctx.onLspGotoDefinition!({ file, line, column });
}

export async function lspFindReferences(
  args: Record<string, unknown>,
  ctx: RpcContext,
): Promise<unknown> {
  requireGraphHook(ctx.onLspFindReferences, "lsp_find_references");
  const file = typeof args.file === "string" ? args.file : "";
  const line = typeof args.line === "number" ? args.line : NaN;
  const column = typeof args.column === "number" ? args.column : NaN;
  if (!file || !Number.isFinite(line) || !Number.isFinite(column)) {
    throw new Error('"file", "line", and "column" are required');
  }
  const payload: {
    file: string;
    line: number;
    column: number;
    include_declaration?: boolean;
  } = { file, line, column };
  if (typeof args.include_declaration === "boolean") {
    payload.include_declaration = args.include_declaration;
  }
  return ctx.onLspFindReferences!(payload);
}

export async function lspHover(
  args: Record<string, unknown>,
  ctx: RpcContext,
): Promise<unknown> {
  requireGraphHook(ctx.onLspHover, "lsp_hover");
  const file = typeof args.file === "string" ? args.file : "";
  const line = typeof args.line === "number" ? args.line : NaN;
  const column = typeof args.column === "number" ? args.column : NaN;
  if (!file || !Number.isFinite(line) || !Number.isFinite(column)) {
    throw new Error('"file", "line", and "column" are required');
  }
  return ctx.onLspHover!({ file, line, column });
}

export async function lspWorkspaceSymbols(
  args: Record<string, unknown>,
  ctx: RpcContext,
): Promise<unknown> {
  requireGraphHook(ctx.onLspWorkspaceSymbols, "lsp_workspace_symbols");
  const query = typeof args.query === "string" ? args.query : "";
  if (!query) throw new Error('"query" is required');
  const payload: { query: string; limit?: number } = { query };
  if (typeof args.limit === "number") payload.limit = args.limit;
  return ctx.onLspWorkspaceSymbols!(payload);
}

export async function lspListServers(
  _args: Record<string, unknown>,
  ctx: RpcContext,
): Promise<unknown> {
  requireGraphHook(ctx.onLspListServers, "lsp_list_servers");
  return ctx.onLspListServers!();
}

export async function lspShutdownServer(
  args: Record<string, unknown>,
  ctx: RpcContext,
): Promise<unknown> {
  requireGraphHook(ctx.onLspShutdownServer, "lsp_shutdown_server");
  const name = typeof args.name === "string" ? args.name : "";
  if (!name) throw new Error('"name" is required');
  return ctx.onLspShutdownServer!({ name });
}
