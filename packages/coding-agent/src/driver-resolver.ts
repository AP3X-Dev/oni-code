import type { AuthStorage } from "./auth-storage.js";
import type { LLMStreamDriver } from "./llm-driver.js";
import { pickDriver, type PickDriverInput } from "./drivers/index.js";
import type { OniConfig } from "./config.js";

/**
 * Supported driver provider names for v1. Kept as a closed union so that
 * unknown names (e.g. `gemini`, `groq`) fail fast with a friendly error
 * rather than a cryptic SDK-not-found message deep in `pickDriver`.
 */
export type SupportedProvider = "anthropic" | "openai" | "openrouter";

const SUPPORTED: readonly SupportedProvider[] = ["anthropic", "openai", "openrouter"] as const;

function isSupported(name: string): name is SupportedProvider {
  return (SUPPORTED as readonly string[]).includes(name);
}

export type ResolveInputs = {
  /** Parsed CLI args (relevant subset). */
  args: { provider?: string; apiKey?: string };
  /** `OniConfig["providerKeys"]` — keys pulled from env during config load. */
  providerKeys: OniConfig["providerKeys"];
  /** Auth storage — queried for api_key records when env and flag are empty. */
  auth: AuthStorage;
};

export type ResolveResult =
  | {
      ok: true;
      provider: SupportedProvider;
      apiKey: string;
      /** Which layer supplied the key — useful for logging / telemetry. */
      source: "flag" | "env" | "auth";
    }
  | { ok: false; error: string };

/**
 * Resolve `{ provider, apiKey }` for the active turn.
 *
 * Priority (highest wins):
 *   1. `--api-key` CLI flag (any provider specified — or default `anthropic`)
 *   2. env var via `OniConfig.providerKeys` (read through `src/config.ts`, D9)
 *   3. `auth.json` api_key record for the provider
 *
 * Failure modes:
 *   - Unknown provider name → friendly error listing the supported set.
 *   - No key anywhere → error naming the env var + `oni login` path.
 */
export async function resolveProviderAndKey(inputs: ResolveInputs): Promise<ResolveResult> {
  const providerName = inputs.args.provider ?? "anthropic";
  if (!isSupported(providerName)) {
    return {
      ok: false,
      error: `unknown provider "${providerName}". Supported: ${SUPPORTED.join(", ")}.`,
    };
  }

  // Priority 1: --api-key flag.
  if (typeof inputs.args.apiKey === "string" && inputs.args.apiKey.length > 0) {
    return { ok: true, provider: providerName, apiKey: inputs.args.apiKey, source: "flag" };
  }

  // Priority 2: env var from OniConfig.providerKeys.
  const envKey = inputs.providerKeys[providerName];
  if (typeof envKey === "string" && envKey.length > 0) {
    return { ok: true, provider: providerName, apiKey: envKey, source: "env" };
  }

  // Priority 3: auth.json api_key record (OAuth records handled by a
  // separate path — `auth.getValidAccessToken(provider, refresher)` — and
  // are out of scope for this helper).
  const record = await inputs.auth.get(providerName).catch(() => undefined);
  if (record && record.type === "api_key" && typeof record.key === "string" && record.key.length > 0) {
    return { ok: true, provider: providerName, apiKey: record.key, source: "auth" };
  }

  const envVarName = `${providerName.toUpperCase()}_API_KEY`;
  return {
    ok: false,
    error: `No API key configured for ${providerName}. Run \`oni login ${providerName}\` or set ${envVarName}.`,
  };
}

/**
 * Full resolution: run `resolveProviderAndKey` then hand off to `pickDriver`.
 * Keeps the pure resolution helper testable in isolation while giving main.ts
 * a single call-site.
 */
export async function resolveDriver(inputs: ResolveInputs): Promise<
  | { ok: true; driver: LLMStreamDriver; provider: SupportedProvider; source: "flag" | "env" | "auth" }
  | { ok: false; error: string }
> {
  const resolved = await resolveProviderAndKey(inputs);
  if (!resolved.ok) return resolved;
  const pickInput: PickDriverInput = { provider: resolved.provider, apiKey: resolved.apiKey };
  const driver = await pickDriver(pickInput);
  return { ok: true, driver, provider: resolved.provider, source: resolved.source };
}
