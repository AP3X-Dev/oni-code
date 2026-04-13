/**
 * Slice C.1 — Shared MCP client interface.
 *
 * `McpClient` is the transport-agnostic surface the bridge consumes.
 * `McpStdioClient` (existing, S19-minimal) and the upcoming
 * `McpHttpClient` (Slice C.2 — Streamable HTTP) both implement it.
 *
 * Method semantics mirror the MCP 2024-11-05 / 2025-03-26 JSON-RPC
 * envelope: `initialize` followed by an `initialized` notification;
 * `tools/list`, `tools/call`, `resources/list`, `resources/read`,
 * `prompts/list`, `prompts/get`. Implementations are responsible for
 * framing (Content-Length on stdio, request/response or SSE on HTTP),
 * timeout enforcement, and surfacing transport errors with the
 * `EMCP_*` prefix family used by the bridge.
 *
 * The shared payload types (McpServerInfo, McpToolDefinition,
 * McpCallContent, McpCallResult, McpResourceDefinition,
 * McpResourceContent, McpReadResourceResult, McpPromptDefinition,
 * McpGetPromptResult) live here so both clients depend on the same
 * surface. `stdio-client.ts` re-exports them for back-compat with
 * existing call sites.
 */

export interface McpServerInfo {
  name: string;
  version?: string;
}

export interface McpToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface McpCallContent {
  type: "text";
  text: string;
}

export interface McpCallResult {
  content: McpCallContent[];
  isError: boolean;
}

export interface McpResourceDefinition {
  uri: string;
  name: string;
  description?: string;
  mimeType?: string;
}

export interface McpResourceContent {
  uri: string;
  mimeType?: string;
  text?: string;
  blob?: string;
}

export interface McpReadResourceResult {
  contents: McpResourceContent[];
}

export interface McpPromptDefinition {
  name: string;
  description?: string;
  arguments?: Array<{ name: string; description?: string; required?: boolean }>;
}

export interface McpGetPromptResult {
  description?: string;
  messages: Array<{
    role: "user" | "assistant" | "system";
    content: McpCallContent;
  }>;
}

export interface McpInitializeResult {
  protocolVersion: string;
  serverInfo: McpServerInfo;
}

/**
 * Slice D — handler for server-originated JSON-RPC requests
 * (e.g. `elicitation/create`, sampling, list_roots).
 *
 * Implementations of `McpClient` invoke the configured handler for any
 * inbound frame whose `id` does NOT correlate to a pending outbound
 * request and whose `method` is set. Resolved values are sent back to
 * the server as a JSON-RPC `result`; thrown errors are sent back as
 * a JSON-RPC `error` with the thrown message. If no handler is
 * registered, the client replies with `method_not_found` (-32601).
 */
export type ServerRequestHandler = (
  method: string,
  params: unknown,
) => Promise<unknown>;

/**
 * Transport-agnostic MCP client. Either side of `McpBridge` can hold
 * one — stdio (`McpStdioClient`) or Streamable HTTP
 * (`McpHttpClient`, Slice C.2). The bridge consumes only this surface,
 * so adding a new transport is a single class implementing this
 * interface plus a discriminant on `McpServerSpec`.
 */
export interface McpClient {
  readonly initialized: boolean;
  initialize(): Promise<McpInitializeResult>;
  listTools(): Promise<McpToolDefinition[]>;
  callTool(name: string, args: Record<string, unknown>): Promise<McpCallResult>;
  listResources(): Promise<McpResourceDefinition[]>;
  readResource(uri: string): Promise<McpReadResourceResult>;
  listPrompts(): Promise<McpPromptDefinition[]>;
  getPrompt(
    name: string,
    args?: Record<string, unknown>,
  ): Promise<McpGetPromptResult>;
  close(): Promise<void>;
  /**
   * Slice D — register a handler for server-originated requests. Pass
   * `null` to unregister. The handler receives method + params; its
   * resolved value is sent back to the server as a JSON-RPC result.
   * Thrown errors propagate as JSON-RPC error envelopes.
   */
  setServerRequestHandler(handler: ServerRequestHandler | null): void;
}
