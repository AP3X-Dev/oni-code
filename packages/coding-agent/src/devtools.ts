import type { ToolHost } from "./tool-host.js";
import { getConfig } from "./config.js";

export type DevtoolsHandle = {
  url: string;
  stop: () => Promise<void>;
};

export type StartDevtoolsOptions = {
  /** Explicit enable flag; falls back to getConfig().devMode (ONI_DEV env). */
  enabled?: boolean;
  /** Compiled graph skeleton (exposes getGraph()). */
  compiled: { getGraph(): unknown };
  /** ToolHost — only its `.registry` (DynamicToolRegistry) is passed through. */
  toolHost: ToolHost;
  /** Port override (defaults to settings.devtools_port = 7823). */
  port?: number;
  /** Where to write the listening-URL banner (defaults to stderr). */
  stderr?: { write: (s: string) => unknown };
};

/**
 * Start the devtools HTTP server IF enabled. When `enabled` is falsy (and
 * `ONI_DEV` is unset), returns `null` without importing @oni.bot/devtools —
 * the module stays out of the hot path.
 *
 * Dynamic import ensures `cli.ts` → `main.ts` chain doesn't pull devtools
 * into the default bundle graph.
 */
export async function maybeStartDevtools(opts: StartDevtoolsOptions): Promise<DevtoolsHandle | null> {
  const cfg = getConfig();
  const enabled = opts.enabled ?? cfg.devMode;
  if (!enabled) return null;

  const port = opts.port ?? 7823;
  const stderr = opts.stderr ?? process.stderr;

  // Deliberate dynamic import — @oni.bot/devtools is never loaded otherwise.
  const { startDevtools } = await import("@oni.bot/devtools");
  const server = await startDevtools({
    graph: opts.compiled as unknown as Parameters<typeof startDevtools>[0]["graph"],
    registry: opts.toolHost.registry as unknown as Parameters<typeof startDevtools>[0]["registry"],
    port,
  });

  stderr.write(`devtools: ${server.url}\n`);

  return {
    url: server.url,
    stop: () => server.stop(),
  };
}

/**
 * Test helper: reads the raw source of this module to confirm that
 * `@oni.bot/devtools` only appears inside a dynamic import (never at top
 * level). The build-time tree-shaking guarantee in PRP §16 depends on this.
 */
export const DEVTOOLS_IMPORT_SENTINEL = "import(\"@oni.bot/devtools\")";
