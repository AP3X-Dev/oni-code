import { promises as fs } from "node:fs";
import { resolveShellCredential } from "./providers/shell-credential.js";
export { ShellCredentialDisabledError } from "./providers/shell-credential.js";
import { join } from "node:path";
import { getProcessEnvSnapshot } from "./config.js";
import type { ModelRecord } from "./model-resolver.js";

export type ProviderApiKind =
  | "anthropic"
  | "openai"
  | "openai-completions"
  | "codex-exec"
  | "claude-code";

export type ProviderRegistryEntry = {
  api: ProviderApiKind;
  baseUrl?: string;
  apiKey?: string; // env-var name OR `!shell-cmd` OR literal key
  authHeader?: boolean;
  models: ProviderModelEntry[];
};

export type ProviderModelEntry = {
  id: string;
  contextWindow?: number;
  maxTokens?: number;
  reasoning?: boolean;
  isAlias?: boolean;
};

export type ModelsConfig = {
  providers: Record<string, ProviderRegistryEntry>;
};

export const BUILTIN_PROVIDERS: Record<string, ProviderRegistryEntry> = {
  anthropic: {
    api: "anthropic",
    baseUrl: "https://api.anthropic.com",
    apiKey: "ANTHROPIC_API_KEY",
    authHeader: false,
    models: [
      { id: "claude-opus-4-6", contextWindow: 1_000_000, maxTokens: 32_000, reasoning: true, isAlias: true },
      { id: "claude-sonnet-4-6", contextWindow: 1_000_000, maxTokens: 32_000, reasoning: true, isAlias: true },
      { id: "claude-haiku-4-5-20251001", contextWindow: 200_000, maxTokens: 8_000, reasoning: true },
    ],
  },
  openai: {
    api: "openai",
    baseUrl: "https://api.openai.com/v1",
    apiKey: "OPENAI_API_KEY",
    authHeader: true,
    models: [
      { id: "gpt-4o", contextWindow: 128_000, maxTokens: 16_384, reasoning: false, isAlias: true },
      { id: "o3-mini", contextWindow: 200_000, maxTokens: 100_000, reasoning: true, isAlias: true },
    ],
  },
  openrouter: {
    api: "openai-completions",
    baseUrl: "https://openrouter.ai/api/v1",
    apiKey: "OPENROUTER_API_KEY",
    authHeader: true,
    models: [],
  },
  codex: {
    api: "codex-exec",
    authHeader: false,
    models: [
      { id: "default", contextWindow: 200_000, maxTokens: 100_000, reasoning: true, isAlias: true },
    ],
  },
  "claude-code": {
    api: "claude-code",
    authHeader: false,
    models: [
      { id: "default", contextWindow: 1_000_000, maxTokens: 32_000, reasoning: true, isAlias: true },
      { id: "sonnet", contextWindow: 1_000_000, maxTokens: 32_000, reasoning: true, isAlias: true },
      { id: "opus", contextWindow: 1_000_000, maxTokens: 32_000, reasoning: true, isAlias: true },
    ],
  },
};

export function providerRequiresApiKey(entry: ProviderRegistryEntry): boolean {
  return entry.api !== "codex-exec" && entry.api !== "claude-code";
}

/**
 * Resolve a config value through three forms:
 *   - `!command args...`  → run shell and trim stdout (gated — see below)
 *   - `ENV_VAR`           → look up env var (returns "" if unset)
 *   - literal             → return as-is
 *
 * A literal that happens to look like an env-var name (`FOO_BAR`) will be
 * treated as a literal; we only consult the env map when it's passed in.
 *
 * Opt-8 Item #18 — shell-backed resolution (`!cmd`) is OFF by default.
 * Pass `options.allowShell: true` to opt in. When shell is disabled and
 * the caller passes a `!cmd` value, `ShellCredentialDisabledError` is
 * thrown (code `EPROVIDERS_SHELL_DISABLED`). When enabled, results are
 * cached per-process so repeated resolutions don't re-exec the shell.
 */
export function resolveConfigValue(
  raw: string,
  env: NodeJS.ProcessEnv = getProcessEnvSnapshot(),
  options?: { allowShell?: boolean },
): string {
  if (!raw) return raw;
  if (raw.startsWith("!")) {
    return resolveShellCredential(raw.slice(1).trim(), {
      allowShell: options?.allowShell === true,
    });
  }
  // Recognized env-var pattern: letters/digits/underscores only.
  if (/^[A-Z][A-Z0-9_]*$/.test(raw)) {
    return env[raw] ?? "";
  }
  return raw;
}

export async function readModelsConfig(configRoot: string): Promise<ModelsConfig | undefined> {
  const path = join(configRoot, "models.json");
  try {
    const raw = await fs.readFile(path, "utf8");
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || !parsed.providers) return undefined;
    return parsed as ModelsConfig;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw e;
  }
}

/** Merge built-in + user-supplied (`models.json`) providers. User wins on key collision. */
export function mergeProviderRegistries(
  user?: ModelsConfig | undefined,
): Record<string, ProviderRegistryEntry> {
  if (!user) return { ...BUILTIN_PROVIDERS };
  return { ...BUILTIN_PROVIDERS, ...user.providers };
}

/** Flatten a provider registry into the flat ModelRecord list expected by model-resolver. */
export function flattenRegistry(
  providers: Record<string, ProviderRegistryEntry>,
): ModelRecord[] {
  const out: ModelRecord[] = [];
  for (const [providerName, reg] of Object.entries(providers)) {
    for (const m of reg.models) {
      const capabilities: ModelRecord["capabilities"] = {};
      if (m.reasoning !== undefined) capabilities.reasoning = m.reasoning;
      out.push({
        provider: providerName,
        id: m.id,
        isAlias: m.isAlias ?? false,
        ...(Object.keys(capabilities).length > 0 ? { capabilities } : {}),
      });
    }
  }
  return out;
}

export type ApiKeyLookup = {
  /** Highest priority: CLI `--api-key`. */
  cliApiKey?: string;
  /** Auth storage (auth.json). */
  authKey?: string;
  /** Env variable override (resolved from providers[].apiKey). */
  envKey?: string;
  /** Models.json declared fallback. */
  fallback?: string;
};

/**
 * Apply the §11 key precedence: CLI > auth.json > env var > models.json fallback.
 */
export function pickApiKey(lookup: ApiKeyLookup): string | undefined {
  return lookup.cliApiKey || lookup.authKey || lookup.envKey || lookup.fallback || undefined;
}
