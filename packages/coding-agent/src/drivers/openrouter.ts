import { OpenAIDriver, type OpenAIClientLike } from "./openai.js";

/**
 * OpenRouter speaks the OpenAI chat-completions protocol at a different
 * baseURL. The driver itself is just an OpenAIDriver — the client instance
 * differs (pointed at https://openrouter.ai/api/v1) at wire-up time.
 */
export class OpenRouterDriver extends OpenAIDriver {
  constructor(client: OpenAIClientLike) {
    super(client);
  }
}
