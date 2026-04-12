import { basename, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { ExtensionAPI } from "../types.js";
import type { ExtensionHost } from "./runner.js";

/**
 * Extension module contract: `export default function setup(api: ExtensionAPI)`.
 */
export type ExtensionModule = {
  default: (api: ExtensionAPI) => unknown | Promise<unknown>;
};

/**
 * Derive an extension name from its file path. `foo/bar.ts` → `bar`.
 * Collisions are resolved first-wins in ExtensionHost.load().
 */
export function extensionNameFromPath(path: string): string {
  const base = basename(path);
  const dot = base.lastIndexOf(".");
  return dot > 0 ? base.slice(0, dot) : base;
}

export type LoadExtensionFileOptions = {
  host: ExtensionHost;
  /** Optional override for the dynamic importer (test seam). */
  importer?: (url: string) => Promise<ExtensionModule>;
};

export async function loadExtensionFile(path: string, opts: LoadExtensionFileOptions): Promise<void> {
  const name = extensionNameFromPath(path);
  const absolute = resolve(path);
  const url = pathToFileURL(absolute).href + `?t=${Date.now()}`; // cache-bust for reloads
  const importer = opts.importer ?? ((u: string) => import(u) as Promise<ExtensionModule>);
  const mod = await importer(url);
  if (typeof mod.default !== "function") {
    throw new Error(`extension ${path} has no default export (expected function setup(api))`);
  }
  await opts.host.load(name, absolute, mod.default);
}

export type WatchExtensionsOptions = {
  host: ExtensionHost;
  dirs: readonly string[];
  /** Debounce window for file events (default 200ms per PRP §14). */
  debounceMs?: number;
  /** Optional override for the dynamic importer (test seam). */
  importer?: (url: string) => Promise<ExtensionModule>;
};

export type ExtensionWatcher = {
  close(): Promise<void>;
  /** Names currently loaded. */
  loaded(): string[];
};

/**
 * Watch one or more extension directories. On each stable file change, the
 * module is dynamic-imported with a cache-busting query so hot-reload picks
 * up the new code. Reloads preserve extension identity (same derived name).
 */
export async function watchExtensionDirs(opts: WatchExtensionsOptions): Promise<ExtensionWatcher> {
  const { default: chokidar } = await import("chokidar");
  const debounceMs = opts.debounceMs ?? 200;

  const watcher = chokidar.watch(opts.dirs.slice(), {
    ignoreInitial: false,
    awaitWriteFinish: { stabilityThreshold: debounceMs, pollInterval: Math.max(20, Math.floor(debounceMs / 4)) },
  });

  const importer = opts.importer ?? ((u: string) => import(u) as Promise<ExtensionModule>);

  const onFile = async (path: string, kind: "add" | "change" | "unlink") => {
    if (!/\.(ts|tsx|js|mjs|cjs)$/.test(path)) return;
    const name = extensionNameFromPath(path);
    if (kind === "unlink") {
      await opts.host.unload(name);
      return;
    }
    try {
      const absolute = resolve(path);
      const url = pathToFileURL(absolute).href + `?t=${Date.now()}`;
      const mod = await importer(url);
      if (typeof mod.default !== "function") {
        opts.host.emit("extension_error", {
          extension: name,
          event: "load",
          error: `no default export in ${path}`,
        });
        return;
      }
      if (kind === "change") {
        await opts.host.reload(name, absolute, mod.default);
      } else {
        await opts.host.load(name, absolute, mod.default);
      }
    } catch (e) {
      opts.host.emit("extension_error", {
        extension: name,
        event: "load",
        error: (e as Error).message ?? String(e),
      });
    }
  };

  watcher.on("add", (p) => void onFile(p, "add"));
  watcher.on("change", (p) => void onFile(p, "change"));
  watcher.on("unlink", (p) => void onFile(p, "unlink"));

  return {
    async close() {
      await watcher.close();
    },
    loaded() {
      return opts.host.list();
    },
  };
}
