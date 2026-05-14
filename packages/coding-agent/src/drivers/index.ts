import { AnthropicDriver } from "./anthropic.js";
import { ClaudeCodeDriver } from "./claude-code.js";
import { CodexExecDriver } from "./codex-exec.js";
import { OpenAIDriver } from "./openai.js";
import { OpenRouterDriver } from "./openrouter.js";

/**
 * Barrel re-exports for the built-in provider drivers. The live-turn path builds
 * these through `DispatchDriver` (./dispatch.ts); direct instantiation is
 * still supported for callers that want a single-provider client (tests,
 * advanced embedders).
 */
export { AnthropicDriver, ClaudeCodeDriver, CodexExecDriver, OpenAIDriver, OpenRouterDriver };
export type { AnthropicClientLike, AnthropicStreamEvent } from "./anthropic.js";
export type { ClaudeCodeDriverOptions, ClaudeCodePermissionMode } from "./claude-code.js";
export type { CodexExecDriverOptions } from "./codex-exec.js";
export type { OpenAIClientLike, OpenAIStreamChunk } from "./openai.js";
