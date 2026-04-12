import { AnthropicDriver } from "./anthropic.js";
import { OpenAIDriver } from "./openai.js";
import { OpenRouterDriver } from "./openrouter.js";

/**
 * Barrel re-exports for the three SDK drivers. The live-turn path builds
 * these through `DispatchDriver` (./dispatch.ts); direct instantiation is
 * still supported for callers that want a single-provider client (tests,
 * advanced embedders).
 */
export { AnthropicDriver, OpenAIDriver, OpenRouterDriver };
export type { AnthropicClientLike, AnthropicStreamEvent } from "./anthropic.js";
export type { OpenAIClientLike, OpenAIStreamChunk } from "./openai.js";
