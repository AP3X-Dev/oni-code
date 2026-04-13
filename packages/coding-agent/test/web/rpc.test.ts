import { describe, expect, it } from "vitest";
import { createRpcHandlers, type RpcContext } from "../../src/modes/rpc.js";

function makeCtx(overrides: Partial<RpcContext>): RpcContext {
  return {
    sessionStore: {} as unknown as RpcContext["sessionStore"],
    emitEvent: () => {},
    ...overrides,
  } as RpcContext;
}

describe("S16 — RPC handlers", () => {
  it("web_fetch rejects empty url", async () => {
    const h = createRpcHandlers();
    const ctx = makeCtx({
      onWebFetch: async () => ({
        content: "",
        status: 200,
        final_url: "",
        content_type: "",
        truncated: false,
        bytes_read: 0,
      }),
    });
    await expect(h.web_fetch!({}, ctx)).rejects.toThrow(/required/);
  });

  it("web_fetch dispatches to ctx hook with optional args", async () => {
    let received: unknown = null;
    const h = createRpcHandlers();
    const ctx = makeCtx({
      onWebFetch: async (args) => {
        received = args;
        return {
          content: "x",
          status: 200,
          final_url: "https://x",
          content_type: "text/plain",
          truncated: false,
          bytes_read: 1,
        };
      },
    });
    await h.web_fetch!(
      { url: "https://x", max_bytes: 1024, timeout_ms: 500 },
      ctx,
    );
    expect(received).toEqual({ url: "https://x", max_bytes: 1024, timeout_ms: 500 });
  });

  it("web_search forwards optional country/language/limit", async () => {
    let received: unknown = null;
    const h = createRpcHandlers();
    const ctx = makeCtx({
      onWebSearch: async (args) => {
        received = args;
        return { provider: "brave", results: [] };
      },
    });
    await h.web_search!(
      { query: "foo", limit: 5, country: "us", language: "en" },
      ctx,
    );
    expect(received).toMatchObject({ query: "foo", limit: 5, country: "us", language: "en" });
  });

  it("web_search rejects empty query", async () => {
    const h = createRpcHandlers();
    const ctx = makeCtx({
      onWebSearch: async () => ({ provider: "brave", results: [] }),
    });
    await expect(h.web_search!({}, ctx)).rejects.toThrow(/required/);
  });
});
