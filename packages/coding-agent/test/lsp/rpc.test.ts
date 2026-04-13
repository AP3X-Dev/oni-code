import { describe, expect, it } from "vitest";
import { createRpcHandlers, type RpcContext } from "../../src/modes/rpc.js";

function makeCtx(overrides: Partial<RpcContext>): RpcContext {
  return {
    sessionStore: {} as unknown as RpcContext["sessionStore"],
    emitEvent: () => {},
    ...overrides,
  } as RpcContext;
}

describe("S15 — RPC handlers", () => {
  it("lsp_goto_definition rejects missing args", async () => {
    const h = createRpcHandlers();
    const ctx = makeCtx({ onLspGotoDefinition: async () => ({ locations: [] }) });
    await expect(h.lsp_goto_definition!({}, ctx)).rejects.toThrow(/required/);
  });

  it("lsp_goto_definition dispatches to ctx hook", async () => {
    let received: unknown = null;
    const h = createRpcHandlers();
    const ctx = makeCtx({
      onLspGotoDefinition: async (args) => {
        received = args;
        return { locations: [] };
      },
    });
    await h.lsp_goto_definition!({ file: "a.ts", line: 3, column: 5 }, ctx);
    expect(received).toEqual({ file: "a.ts", line: 3, column: 5 });
  });

  it("lsp_find_references forwards include_declaration when provided", async () => {
    let received: unknown = null;
    const h = createRpcHandlers();
    const ctx = makeCtx({
      onLspFindReferences: async (args) => {
        received = args;
        return { locations: [] };
      },
    });
    await h.lsp_find_references!(
      { file: "a.ts", line: 1, column: 1, include_declaration: true },
      ctx,
    );
    expect(received).toMatchObject({ include_declaration: true });
  });

  it("lsp_workspace_symbols forwards limit when provided", async () => {
    let received: unknown = null;
    const h = createRpcHandlers();
    const ctx = makeCtx({
      onLspWorkspaceSymbols: async (args) => {
        received = args;
        return { symbols: [] };
      },
    });
    await h.lsp_workspace_symbols!({ query: "foo", limit: 5 }, ctx);
    expect(received).toEqual({ query: "foo", limit: 5 });
  });

  it("lsp_list_servers / lsp_shutdown_server wire through", async () => {
    const h = createRpcHandlers();
    const ctx = makeCtx({
      onLspListServers: async () => ({ servers: [{ name: "typescript", state: "ready" }] }),
      onLspShutdownServer: async ({ name }) => ({ stopped: name === "typescript" }),
    });
    const list = (await h.lsp_list_servers!({}, ctx)) as {
      servers: Array<{ name: string }>;
    };
    expect(list.servers[0]!.name).toBe("typescript");
    const stop = (await h.lsp_shutdown_server!({ name: "typescript" }, ctx)) as {
      stopped: boolean;
    };
    expect(stop.stopped).toBe(true);
  });
});
