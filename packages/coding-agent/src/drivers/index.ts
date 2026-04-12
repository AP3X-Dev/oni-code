import type { LLMStreamDriver } from "../llm-driver.js";
import { AnthropicDriver, type AnthropicClientLike } from "./anthropic.js";
import { OpenAIDriver, type OpenAIClientLike } from "./openai.js";
import { OpenRouterDriver } from "./openrouter.js";

export { AnthropicDriver, OpenAIDriver, OpenRouterDriver };
export type { AnthropicClientLike, AnthropicStreamEvent } from "./anthropic.js";
export type { OpenAIClientLike, OpenAIStreamChunk } from "./openai.js";

export type PickDriverInput =
  | { provider: "anthropic"; apiKey: string }
  | { provider: "openai"; apiKey: string }
  | { provider: "openrouter"; apiKey: string; baseURL?: string };

/**
 * Factory — resolves a provider name + api key into a live LLMStreamDriver.
 * Dynamic-imports the SDKs so non-driver code paths (tests, tool-only flows)
 * don't pull the SDKs into the bundle graph.
 */
export async function pickDriver(input: PickDriverInput): Promise<LLMStreamDriver> {
  switch (input.provider) {
    case "anthropic": {
      const mod = await import("@anthropic-ai/sdk");
      const client = new mod.default({ apiKey: input.apiKey });
      return new AnthropicDriver(client as unknown as AnthropicClientLike);
    }
    case "openai": {
      const mod = await import("openai");
      const client = new mod.default({ apiKey: input.apiKey });
      return new OpenAIDriver(client as unknown as OpenAIClientLike);
    }
    case "openrouter": {
      const mod = await import("openai");
      const client = new mod.default({
        apiKey: input.apiKey,
        baseURL: input.baseURL ?? "https://openrouter.ai/api/v1",
      });
      return new OpenRouterDriver(client as unknown as OpenAIClientLike);
    }
  }
}
