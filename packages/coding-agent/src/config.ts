/**
 * Centralized env-var reads for @oni.bot/coding-agent.
 *
 * Per PRP §20 D9: NO other module in `src/` may read `process.env.*` directly.
 * Everything flows through {@link getConfig} so tests can reason about env
 * precedence and so sensitive keys can be redacted from logs in one place.
 */

import { homedir } from "node:os";
import { join, resolve } from "node:path";

export type OniConfig = {
  /** Config root — `~/.oni/agent` by default, override via `ONI_CODING_AGENT_DIR`. */
  configRoot: string;
  /** `ONI_OFFLINE` → skip startup network ops. */
  offline: boolean;
  /** `ONI_SKIP_VERSION_CHECK` → skip npm version check. */
  skipVersionCheck: boolean;
  /** `ONI_PACKAGE_DIR` override for bundled asset dir (Nix/Guix). */
  packageDir: string | undefined;
  /** `ONI_TIMING` → print internal phase timings. */
  timing: boolean;
  /** `ONI_HARDWARE_CURSOR` → show hardware cursor. */
  hardwareCursor: boolean;
  /** `ONI_CLEAR_ON_SHRINK` → clear empty rows on terminal shrink. */
  clearOnShrink: boolean;
  /** `ONI_DEV` → start devtools server. */
  devMode: boolean;
  /** `EDITOR` / `VISUAL` (in that order). */
  editor: string | undefined;
  /** Local HTTP API key for `oni serve`; defaults are applied by the server. */
  httpApiKey: string | undefined;

  /** Provider API keys (resolved from env; per-provider fallback chain lives in providers.ts). */
  providerKeys: {
    anthropic: string | undefined;
    openai: string | undefined;
    openrouter: string | undefined;
  };
};

function parseBool(value: string | undefined): boolean {
  if (!value) return false;
  const v = value.toLowerCase();
  return v === "1" || v === "true" || v === "yes" || v === "on";
}

function defaultConfigRoot(env: NodeJS.ProcessEnv): string {
  const override = env["ONI_CODING_AGENT_DIR"];
  if (override) return resolve(override);
  return join(homedir(), ".oni", "agent");
}

/**
 * Read configuration from a ProcessEnv snapshot. Passing `env` explicitly makes
 * this testable without mutating the real `process.env`.
 */
export function readConfig(env: NodeJS.ProcessEnv = process.env): OniConfig {
  return {
    configRoot: defaultConfigRoot(env),
    offline: parseBool(env["ONI_OFFLINE"]),
    skipVersionCheck: parseBool(env["ONI_SKIP_VERSION_CHECK"]),
    packageDir: env["ONI_PACKAGE_DIR"],
    timing: parseBool(env["ONI_TIMING"]),
    hardwareCursor: parseBool(env["ONI_HARDWARE_CURSOR"]),
    clearOnShrink: parseBool(env["ONI_CLEAR_ON_SHRINK"]),
    devMode: parseBool(env["ONI_DEV"]),
    editor: env["VISUAL"] ?? env["EDITOR"],
    httpApiKey: env["ONI_HTTP_API_KEY"],
    providerKeys: {
      anthropic: env["ANTHROPIC_API_KEY"],
      openai: env["OPENAI_API_KEY"],
      openrouter: env["OPENROUTER_API_KEY"],
    },
  };
}

let cached: OniConfig | undefined;

/** Cached singleton. Call {@link resetConfigForTests} between test cases. */
export function getConfig(): OniConfig {
  if (!cached) cached = readConfig();
  return cached;
}

/** Test-only escape hatch — lets a test swap in a new env snapshot. */
export function resetConfigForTests(env?: NodeJS.ProcessEnv): void {
  cached = env === undefined ? undefined : readConfig(env);
}

/** Shallow snapshot of process.env for tool subprocesses to inherit. */
export function getProcessEnvSnapshot(): NodeJS.ProcessEnv {
  return { ...process.env };
}

/** Default Windows shell resolved from COMSPEC (falls back to `cmd.exe`). */
export function getWindowsComspec(): string {
  return process.env["COMSPEC"] || "cmd.exe";
}
