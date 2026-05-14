import type { DriverEvent, DriverRequest, LLMStreamDriver } from "../llm-driver.js";
import type { ProviderRegistryEntry, ProviderApiKind } from "../providers.js";
import { providerRequiresApiKey, resolveConfigValue } from "../providers.js";
import { AnthropicDriver, type AnthropicClientLike } from "./anthropic.js";
import { ClaudeCodeDriver } from "./claude-code.js";
import { CodexExecDriver } from "./codex-exec.js";
import { OpenAIDriver, type OpenAIClientLike } from "./openai.js";
import { OpenRouterDriver } from "./openrouter.js";

/**
 * Resolves an API key for a single provider entry. Priority:
 *   1. caller-supplied `providerKeys[name]` (CLI flag / env / auth cascade
 *      already happened in `driver-resolver.ts` for the default provider;
 *      tests can inject values too).
 *   2. `entry.apiKey` resolved via `resolveConfigValue` (env var name,
 *      `!shell-cmd`, or literal).
 *   3. An async auth lookup callback (typically `AuthStorage.get(name)` for
 *      api_key records).
 *
 * Returns `undefined` when no key is available — `DispatchDriver` surfaces
 * that as a clear error at stream time so the user sees which provider
 * is missing a credential.
 */
export type ProviderKeyResolver = (
  providerName: string,
  entry: ProviderRegistryEntry,
) => Promise<string | undefined>;

export type DispatchDriverOptions = {
  /** Merged registry (built-ins + models.json). */
  providers: Record<string, ProviderRegistryEntry>;
  /** Looks up an API key for a given provider lazily (first use only). */
  resolveKey: ProviderKeyResolver;
  /**
   * Default provider to use when `req.model` has no `provider/` prefix.
   * Typically `settings.default_provider` or the CLI flag's provider.
   */
  defaultProvider?: string;
  /**
   * Pre-built driver overrides. Tests inject `MockDriver`s per provider to
   * avoid real SDK calls. When present, `resolveKey` is skipped for that
   * provider.
   */
  preBuilt?: Record<string, LLMStreamDriver>;
};

/**
 * Routes `stream()` to the right underlying SDK driver based on the
 * `provider/` prefix in `req.model`. Lazy-instantiates each provider's
 * driver on first use and caches it.
 *
 * Model string conventions:
 *   - `"provider/model-id"` — explicit; `provider` must exist in the registry.
 *   - `"model-id"` (no slash) — uses `defaultProvider`.
 *
 * The delegated `req.model` sent to the underlying driver is just the
 * model-id portion (SDKs don't accept the `provider/` prefix).
 */
export class DispatchDriver implements LLMStreamDriver {
  private readonly cache: Map<string, LLMStreamDriver> = new Map();

  constructor(private readonly opts: DispatchDriverOptions) {
    if (opts.preBuilt) {
      for (const [name, driver] of Object.entries(opts.preBuilt)) {
        this.cache.set(name, driver);
      }
    }
  }

  async *stream(req: DriverRequest): AsyncIterable<DriverEvent> {
    const parsed = parseModel(req.model, this.opts.defaultProvider);
    const entry = this.opts.providers[parsed.provider];
    if (!entry) {
      throw new Error(
        `dispatch: unknown provider "${parsed.provider}" (model "${req.model}"). ` +
          `Known: ${Object.keys(this.opts.providers).join(", ") || "none"}.`,
      );
    }

    const driver = await this.resolveDriver(parsed.provider, entry);
    // Strip the `provider/` prefix before delegating — the underlying SDK
    // expects a bare model id.
    const delegated: DriverRequest = { ...req, model: parsed.modelId };
    for await (const ev of driver.stream(delegated)) {
      yield ev;
    }
  }

  /**
   * S08 — resolve an `LLMStreamDriver` for a specific model string.
   *
   * The compaction node uses this to route summarization through a cheaper
   * `summary_model` without also changing the turn's active model. The
   * returned driver is a thin wrapper around the full DispatchDriver: it
   * preserves the original provider/model routing on `stream()` so the
   * caller can pass `{ model: "openai/gpt-4o-mini" }` and have the OpenAI
   * driver handle the call even when the primary turn is on Anthropic.
   *
   * Implementation note: we return `this` rather than pre-resolving the
   * underlying SDK driver because resolution can fail (missing API key).
   * Deferring to `stream()` surfaces those errors at call time with the
   * same error path as normal turns.
   */
  getDriver(_modelName: string): LLMStreamDriver {
    void _modelName;
    return this;
  }

  private async resolveDriver(
    providerName: string,
    entry: ProviderRegistryEntry,
  ): Promise<LLMStreamDriver> {
    const cached = this.cache.get(providerName);
    if (cached) return cached;

    const needsApiKey = providerRequiresApiKey(entry);
    const apiKey = needsApiKey
      ? await this.opts.resolveKey(providerName, entry)
      : "";
    if (needsApiKey && !apiKey) {
      throw new Error(
        `dispatch: no API key for provider "${providerName}". ` +
          `Run \`oni login ${providerName}\` or set ${providerName.toUpperCase()}_API_KEY.`,
      );
    }

    const driver = await buildDriverForEntry(apiKey ?? "", entry);
    this.cache.set(providerName, driver);
    return driver;
  }
}

function parseModel(
  model: string,
  defaultProvider?: string,
): { provider: string; modelId: string } {
  const slash = model.indexOf("/");
  if (slash > 0) {
    return { provider: model.slice(0, slash), modelId: model.slice(slash + 1) };
  }
  if (!defaultProvider) {
    throw new Error(
      `dispatch: model "${model}" has no provider prefix and no default provider is configured`,
    );
  }
  return { provider: defaultProvider, modelId: model };
}

/**
 * Build the right SDK or local CLI driver for a registry entry. Respects
 * `entry.baseUrl` for custom endpoints (models.json can point at
 * OpenRouter-compatible gateways, self-hosted llama.cpp, etc.).
 */
export async function buildDriverForEntry(
  apiKey: string,
  entry: ProviderRegistryEntry,
): Promise<LLMStreamDriver> {
  switch (entry.api) {
    case "anthropic": {
      const mod = await import("@anthropic-ai/sdk");
      const client = new mod.default({
        apiKey,
        ...(entry.baseUrl ? { baseURL: entry.baseUrl } : {}),
      });
      return new AnthropicDriver(client as unknown as AnthropicClientLike);
    }
    case "openai": {
      const mod = await import("openai");
      const client = new mod.default({
        apiKey,
        ...(entry.baseUrl ? { baseURL: entry.baseUrl } : {}),
      });
      return new OpenAIDriver(client as unknown as OpenAIClientLike);
    }
    case "openai-completions": {
      const mod = await import("openai");
      const client = new mod.default({
        apiKey,
        baseURL: entry.baseUrl ?? "https://openrouter.ai/api/v1",
      });
      return new OpenRouterDriver(client as unknown as OpenAIClientLike);
    }
    case "codex-exec": {
      return new CodexExecDriver({
        cwd: process.cwd(),
      });
    }
    case "claude-code": {
      return new ClaudeCodeDriver({
        cwd: process.cwd(),
      });
    }
    default: {
      // Exhaustiveness guard — if a new api kind is added without updating
      // this switch, TS catches it at compile time.
      const _exhaustive: never = entry.api;
      void _exhaustive;
      throw new Error(`buildDriverForEntry: unsupported api kind`);
    }
  }
}

/**
 * Default resolver that consults provider-keyed env (already read into
 * `OniConfig.providerKeys` at startup), then falls back to the registry
 * entry's declared `apiKey` field (which may name an env var, a shell
 * command, or a literal).
 */
export function makeDefaultKeyResolver(opts: {
  providerKeys: Record<string, string | undefined>;
  authFetcher?: (providerName: string) => Promise<string | undefined>;
  /**
   * Opt-8 Item #18 — gate for shell-backed credentials in registry
   * `apiKey` fields (e.g. `!pass show openai/key`). Defaults to
   * `false`; when false, encountering a `!cmd` value throws
   * `ShellCredentialDisabledError` with code
   * `EPROVIDERS_SHELL_DISABLED`. Callers reading from trusted project
   * settings can opt in via `settings.providers.allow_shell_credentials`.
   */
  allowShellCredentials?: boolean;
}): ProviderKeyResolver {
  return async (providerName, entry) => {
    const fromConfig = opts.providerKeys[providerName];
    if (typeof fromConfig === "string" && fromConfig.length > 0) return fromConfig;
    if (opts.authFetcher) {
      const fromAuth = await opts.authFetcher(providerName);
      if (typeof fromAuth === "string" && fromAuth.length > 0) return fromAuth;
    }
    if (entry.apiKey) {
      const resolved = resolveConfigValue(entry.apiKey, undefined, {
        allowShell: opts.allowShellCredentials === true,
      });
      if (resolved.length > 0) return resolved;
    }
    return undefined;
  };
}

/**
 * Export ApiKind so test harnesses can construct registry-like structs
 * without importing from providers.ts (which pulls in node:child_process
 * via `resolveConfigValue`).
 */
export type { ProviderApiKind };
