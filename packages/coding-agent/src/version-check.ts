import { getConfig } from "./config.js";

export type VersionCheckResult = {
  skipped: true;
  reason: "offline" | "skip_flag";
} | {
  skipped: false;
  /** Latest version string from the fetch (populated only in real runs). */
  latest?: string;
};

export type VersionCheckOptions = {
  /** Explicit override; falls back to getConfig().offline. */
  offline?: boolean;
  /** Explicit override; falls back to getConfig().skipVersionCheck. */
  skipVersionCheck?: boolean;
  /**
   * Injected fetcher — defaults to an HTTP GET against the npm registry.
   * Tests pass a stub so no network traffic is required.
   */
  fetch?: (pkg: string) => Promise<string>;
};

export const DEFAULT_PKG = "@oni.bot/coding-agent";

/**
 * Check whether the installed package is the latest on npm. Returns
 * `{ skipped: true, reason }` when `ONI_OFFLINE=1` or `ONI_SKIP_VERSION_CHECK=1`
 * is set, so startup costs stay zero when the user signals they don't want it.
 *
 * The fetcher is injectable so this function is trivial to test without hitting
 * the network.
 */
export async function maybeCheckVersion(
  pkg: string = DEFAULT_PKG,
  opts: VersionCheckOptions = {},
): Promise<VersionCheckResult> {
  const cfg = getConfig();
  const offline = opts.offline ?? cfg.offline;
  if (offline) return { skipped: true, reason: "offline" };
  const skip = opts.skipVersionCheck ?? cfg.skipVersionCheck;
  if (skip) return { skipped: true, reason: "skip_flag" };
  if (opts.fetch) {
    const latest = await opts.fetch(pkg);
    return { skipped: false, latest };
  }
  return { skipped: false };
}

export type CheckVersionAndWarnOptions = {
  /** Installed version string. */
  currentVersion: string;
  /** Where to write the one-line upgrade notice. */
  stderr: { write: (s: string) => void };
  /** Fetcher returning the latest version string. Omitted = no-op. */
  fetch?: (pkg: string) => Promise<string>;
  /** Package name to check. Default: `@oni.bot/coding-agent`. */
  pkg?: string;
  /** Hard timeout on the fetch (ms). Default 500 — CLI must not block on it. */
  timeoutMs?: number;
};

/**
 * CLI wiring helper (Item #7). Runs `maybeCheckVersion()` with the caller's
 * fetcher, races against a short timeout, and writes a one-line stderr
 * notice when the fetched latest differs from `currentVersion`. Swallows all
 * errors so a dead network never breaks startup.
 */
export async function checkVersionAndWarn(opts: CheckVersionAndWarnOptions): Promise<void> {
  const pkg = opts.pkg ?? DEFAULT_PKG;
  const timeoutMs = opts.timeoutMs ?? 500;
  try {
    const wrappedFetch = opts.fetch
      ? (p: string) => Promise.race<string>([
          opts.fetch!(p),
          new Promise<string>((_, reject) =>
            setTimeout(() => reject(new Error("version-check timeout")), timeoutMs),
          ),
        ])
      : undefined;
    const result = await maybeCheckVersion(pkg, wrappedFetch ? { fetch: wrappedFetch } : {});
    if (result.skipped) return;
    if (result.latest && result.latest !== opts.currentVersion) {
      opts.stderr.write(
        `oni: a newer version is available (installed ${opts.currentVersion}, latest ${result.latest}). Run \`npm install -g ${pkg}\` to upgrade.\n`,
      );
    }
  } catch {
    /* best-effort — version check never breaks startup */
  }
}
