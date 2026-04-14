/**
 * Opt-8 Item #18 — explicit + cached resolution for `!shell-cmd`
 * credentials.
 *
 * Before this module, any `apiKey: "!foo..."` in a provider registry
 * entry (or `models.json` user override) would silently `execSync`
 * during EVERY driver resolution — a startup-latency wildcard and a
 * hardening footgun (arbitrary user shell in the hot path).
 *
 * This module makes the behaviour explicit:
 *
 * - Shell-backed resolution is OFF by default. Callers must pass
 *   `allowShell: true` or the resolver throws
 *   `ShellCredentialDisabledError` (`code === "EPROVIDERS_SHELL_DISABLED"`).
 *
 * - Results are cached per-process keyed on the exact shell command
 *   string. Repeated resolutions of the same `!echo foo` return the
 *   cached value without re-executing. A test hook (`clearShellCredentialCache`)
 *   exists for deterministic test suites; production code should not
 *   call it.
 *
 * - Stdout is trimmed to match the pre-existing `resolveConfigValue`
 *   behaviour.
 *
 * The settings flag that gates this is `settings.providers.allow_shell_credentials`
 * (default `false`). Bootstrap callers read the flag and thread it
 * into `makeDefaultKeyResolver`.
 */

import { execSync } from "node:child_process";

export class ShellCredentialDisabledError extends Error {
  readonly code = "EPROVIDERS_SHELL_DISABLED" as const;
  constructor(public readonly command: string) {
    super(
      `EPROVIDERS_SHELL_DISABLED: shell-backed credential resolution is disabled. ` +
        `Set \`settings.providers.allow_shell_credentials = true\` to opt in. ` +
        `Refused command: "${command.slice(0, 80)}${command.length > 80 ? "…" : ""}"`,
    );
    this.name = "ShellCredentialDisabledError";
  }
}

export interface ResolveShellCredentialOptions {
  /** Must be `true` to permit execution; otherwise throws. */
  allowShell: boolean;
  /** Timeout for the shell command in ms. Default 5_000. */
  timeoutMs?: number;
  /** Injection seam for tests. Receives the command string; should return stdout. */
  execFn?: (cmd: string, timeoutMs: number) => string;
}

const _cache = new Map<string, string>();

function defaultExec(cmd: string, timeoutMs: number): string {
  return execSync(cmd, { encoding: "utf8", timeout: timeoutMs }).toString();
}

/**
 * Resolve a shell credential. `command` is the raw shell string
 * (WITHOUT the leading `!` sentinel — strip before calling).
 *
 * Throws `ShellCredentialDisabledError` if `opts.allowShell` is not
 * `true`. Returns cached stdout on repeated calls for the same
 * command; empty string on exec failure (mirrors the pre-existing
 * `resolveConfigValue` behaviour so regressions in the auth path
 * surface as "missing credential" rather than a hard throw).
 */
export function resolveShellCredential(
  command: string,
  opts: ResolveShellCredentialOptions,
): string {
  if (!opts.allowShell) {
    throw new ShellCredentialDisabledError(command);
  }
  const cached = _cache.get(command);
  if (cached !== undefined) return cached;
  const exec = opts.execFn ?? defaultExec;
  const timeoutMs = opts.timeoutMs ?? 5_000;
  let output = "";
  try {
    output = exec(command, timeoutMs).trim();
  } catch {
    output = "";
  }
  _cache.set(command, output);
  return output;
}

/** Test-only helper. Do not call in production code. */
export function clearShellCredentialCache(): void {
  _cache.clear();
}

/** Test-only introspection. */
export function shellCredentialCacheSize(): number {
  return _cache.size;
}
