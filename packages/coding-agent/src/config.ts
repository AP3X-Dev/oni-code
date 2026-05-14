/**
 * Centralized env-var reads for @oni.bot/coding-agent.
 *
 * Per PRP §20 D9: NO other module in `src/` may read `process.env.*` directly.
 * Everything flows through {@link getConfig} so tests can reason about env
 * precedence and so sensitive keys can be redacted from logs in one place.
 */

import { homedir } from "node:os";
import { readFileSync } from "node:fs";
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

export type ReadConfigOptions = {
  /**
   * Directory containing a local `.env` file. `false` disables `.env` loading.
   *
   * Normal runtime calls load from `process.cwd()`; tests can pass a temp dir
   * explicitly without mutating the real process environment.
   */
  dotEnvCwd?: string | false;
};

function parseDotEnv(raw: string): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const idx = line.indexOf("=");
    if (idx <= 0) continue;
    const name = line.slice(0, idx).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) continue;
    let value = line.slice(idx + 1).trim();
    if (
      value.length >= 2 &&
      ((value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'")))
    ) {
      value = value.slice(1, -1);
    }
    out[name] = value;
  }
  return out;
}

function readDotEnv(cwd: string): NodeJS.ProcessEnv {
  try {
    return parseDotEnv(readFileSync(join(cwd, ".env"), "utf8"));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw e;
  }
}

function mergeDotEnvDefaults(
  env: NodeJS.ProcessEnv,
  options: ReadConfigOptions | undefined,
): NodeJS.ProcessEnv {
  if (options?.dotEnvCwd === false) return env;
  const shouldLoadDotEnv = options?.dotEnvCwd !== undefined || env === process.env;
  if (!shouldLoadDotEnv) return env;
  const cwd = options?.dotEnvCwd ?? process.cwd();
  return { ...readDotEnv(cwd), ...env };
}

/**
 * Read configuration from a ProcessEnv snapshot. Passing `env` explicitly makes
 * this testable without mutating the real `process.env`.
 */
export function readConfig(
  env: NodeJS.ProcessEnv = process.env,
  options?: ReadConfigOptions,
): OniConfig {
  const mergedEnv = mergeDotEnvDefaults(env, options);
  return {
    configRoot: defaultConfigRoot(mergedEnv),
    offline: parseBool(mergedEnv["ONI_OFFLINE"]),
    skipVersionCheck: parseBool(mergedEnv["ONI_SKIP_VERSION_CHECK"]),
    packageDir: mergedEnv["ONI_PACKAGE_DIR"],
    timing: parseBool(mergedEnv["ONI_TIMING"]),
    hardwareCursor: parseBool(mergedEnv["ONI_HARDWARE_CURSOR"]),
    clearOnShrink: parseBool(mergedEnv["ONI_CLEAR_ON_SHRINK"]),
    devMode: parseBool(mergedEnv["ONI_DEV"]),
    editor: mergedEnv["VISUAL"] ?? mergedEnv["EDITOR"],
    httpApiKey: mergedEnv["ONI_HTTP_API_KEY"],
    providerKeys: {
      anthropic: mergedEnv["ANTHROPIC_API_KEY"],
      openai: mergedEnv["OPENAI_API_KEY"],
      openrouter: mergedEnv["OPENROUTER_API_KEY"],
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
