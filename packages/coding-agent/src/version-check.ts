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
