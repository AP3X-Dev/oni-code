import { promises as fs } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { EventEmitter } from "node:events";
import properLockfile from "proper-lockfile";
import type { Settings } from "./types.js";
import { defaultSettings } from "./defaults.js";
import { getConfig } from "./config.js";

export type SettingsScope = "global" | "project";

export type LoadedSettings = {
  values: Settings;
  /** Absolute paths that contributed (global then project, in merge order). */
  sources: string[];
  /** Non-fatal parse errors — empty when all files were valid / missing. */
  errors: string[];
  /** Discovered project-settings path, if any. */
  projectPath: string | undefined;
  /** Global-settings path (may not exist on disk yet). */
  globalPath: string;
};

function isPlainObject(x: unknown): x is Record<string, unknown> {
  return typeof x === "object" && x !== null && !Array.isArray(x);
}

/**
 * Deep-merge `override` onto `base`:
 *   - plain-object values: recursively merged
 *   - arrays + primitives + undefined: override replaces base
 *   - undefined override values are ignored (preserves base)
 */
export function deepMergeSettings<T>(base: T, override: Partial<T>): T {
  if (!isPlainObject(base) || !isPlainObject(override)) return (override ?? base) as T;
  const out: Record<string, unknown> = { ...(base as Record<string, unknown>) };
  for (const [key, value] of Object.entries(override as Record<string, unknown>)) {
    if (value === undefined) continue;
    const baseValue = out[key];
    if (isPlainObject(baseValue) && isPlainObject(value)) {
      out[key] = deepMergeSettings(baseValue, value as Record<string, unknown>);
    } else {
      out[key] = value;
    }
  }
  return out as T;
}

async function readJsonIfExists(
  path: string,
  errors: string[],
): Promise<Record<string, unknown> | undefined> {
  try {
    const raw = await fs.readFile(path, "utf8");
    try {
      const parsed = JSON.parse(raw);
      if (!isPlainObject(parsed)) {
        errors.push(`${path}: expected a JSON object, got ${typeof parsed}`);
        return undefined;
      }
      return parsed;
    } catch (e) {
      errors.push(`${path}: malformed JSON — ${(e as Error).message}`);
      return undefined;
    }
  } catch (e) {
    const err = e as NodeJS.ErrnoException;
    if (err.code === "ENOENT") return undefined;
    errors.push(`${path}: ${err.message}`);
    return undefined;
  }
}

async function findProjectSettings(cwd: string): Promise<string | undefined> {
  let dir = resolve(cwd);
  for (;;) {
    const candidate = join(dir, ".oni", "settings.json");
    try {
      await fs.access(candidate);
      return candidate;
    } catch {
      /* not here, continue */
    }
    const parent = dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

export type SettingsManagerEvents = {
  /** Fires after a watched file changes and load() has produced a fresh snapshot. */
  change: [LoadedSettings];
};

/**
 * Settings are a merge of global + project on top of defaults. This manager
 * reads, writes (atomically, lock-guarded), and optionally watches the
 * contributing files for hot-reload.
 */
export class SettingsManager extends EventEmitter {
  private loaded: LoadedSettings | undefined;
  private watchers: Array<() => Promise<void>> = [];

  constructor(
    private readonly cwd: string = process.cwd(),
    private readonly configRoot: string = getConfig().configRoot,
  ) {
    super();
  }

  /** Resolve and deep-merge global + project + defaults. Idempotent. */
  async load(): Promise<LoadedSettings> {
    const errors: string[] = [];
    const globalPath = join(this.configRoot, "settings.json");
    const projectPath = await findProjectSettings(this.cwd);

    const globalRaw = await readJsonIfExists(globalPath, errors);
    const projectRaw = projectPath ? await readJsonIfExists(projectPath, errors) : undefined;

    const sources: string[] = [];
    let merged: Settings = defaultSettings();
    if (globalRaw) {
      merged = deepMergeSettings(merged, globalRaw as Partial<Settings>);
      sources.push(globalPath);
    }
    if (projectRaw) {
      merged = deepMergeSettings(merged, projectRaw as Partial<Settings>);
      sources.push(projectPath as string);
    }

    this.loaded = { values: merged, sources, errors, projectPath, globalPath };
    return this.loaded;
  }

  /** Return the currently merged value. Throws if load() hasn't run yet. */
  get<K extends keyof Settings>(key: K): Settings[K] {
    if (!this.loaded) throw new Error("SettingsManager.get() called before load()");
    return this.loaded.values[key];
  }

  /** Shallow snapshot of the merged settings. */
  snapshot(): LoadedSettings {
    if (!this.loaded) throw new Error("SettingsManager.snapshot() called before load()");
    return this.loaded;
  }

  /**
   * Write a single field into the specified scope's JSON file. Creates the
   * file (and parent dirs) if missing. Preserves all other keys in that file.
   * Uses proper-lockfile to serialize concurrent writes.
   */
  async set<K extends keyof Settings>(
    key: K,
    value: Settings[K],
    scope: SettingsScope,
  ): Promise<void> {
    const path =
      scope === "global"
        ? join(this.configRoot, "settings.json")
        : join(this.cwd, ".oni", "settings.json");

    await fs.mkdir(dirname(path), { recursive: true });
    // Ensure file exists for proper-lockfile (it doesn't create targets itself).
    try {
      await fs.access(path);
    } catch {
      await fs.writeFile(path, "{}\n", "utf8");
    }

    const release = await properLockfile.lock(path, { retries: { retries: 5, minTimeout: 20 } });
    try {
      const raw = await fs.readFile(path, "utf8");
      let current: Record<string, unknown> = {};
      try {
        const parsed = JSON.parse(raw);
        if (isPlainObject(parsed)) current = parsed;
      } catch {
        /* malformed — rewriting from scratch is preferable to losing the write */
      }
      current[key as string] = value as unknown;
      const serialized = JSON.stringify(current, null, 2) + "\n";
      await fs.writeFile(path, serialized, "utf8");
    } finally {
      await release();
    }

    // Invalidate cached snapshot; caller can `load()` again when they need fresh.
    this.loaded = undefined;
  }

  /**
   * Watch global + project settings files for changes. On any change, reload
   * and emit a `change` event with the new LoadedSettings. Lazy-imports
   * chokidar so boot time stays low for non-interactive modes.
   */
  async watch(): Promise<void> {
    if (this.watchers.length > 0) return;
    const { default: chokidar } = await import("chokidar");

    const paths = [
      join(this.configRoot, "settings.json"),
      ...(this.loaded?.projectPath ? [this.loaded.projectPath] : []),
    ];
    if (!this.loaded?.projectPath) {
      // Also watch the cwd's .oni dir so we catch the file appearing later.
      paths.push(join(this.cwd, ".oni", "settings.json"));
    }

    const watcher = chokidar.watch(paths, {
      ignoreInitial: true,
      awaitWriteFinish: { stabilityThreshold: 150, pollInterval: 20 },
    });

    watcher.on("all", () => {
      void this.load().then((snap) => this.emit("change", snap));
    });

    this.watchers.push(async () => {
      await watcher.close();
    });
  }

  async close(): Promise<void> {
    for (const stop of this.watchers) await stop();
    this.watchers = [];
  }
}
