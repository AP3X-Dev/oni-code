import { promises as fs } from "node:fs";
import { basename, join } from "node:path";
import type { ThemeSchema } from "../types.js";
import { BUILTIN_THEMES, COLOR_KEYS } from "./builtins.js";
import { getConfig } from "../config.js";

export type LoadedTheme = {
  theme: ThemeSchema;
  /** Where this theme came from (for diagnostics). */
  source: "builtin" | "user" | "project" | "file";
};

export type ThemeIndex = {
  themes: Map<string, LoadedTheme>;
  errors: string[];
};

export function validateTheme(raw: unknown): { theme?: ThemeSchema; error?: string } {
  if (!raw || typeof raw !== "object") return { error: "theme must be an object" };
  const obj = raw as Record<string, unknown>;
  if (typeof obj.name !== "string" || obj.name.length === 0) return { error: 'theme "name" is required' };
  const colorsRaw = obj.colors;
  if (!colorsRaw || typeof colorsRaw !== "object") return { error: 'theme "colors" is required' };
  const colors = colorsRaw as Record<string, unknown>;
  const missing: string[] = [];
  for (const key of COLOR_KEYS) {
    if (typeof colors[key] !== "string") missing.push(key);
  }
  if (missing.length > 0) {
    return { error: `theme missing colors: ${missing.slice(0, 5).join(", ")}${missing.length > 5 ? "…" : ""}` };
  }
  const vars = (obj.vars && typeof obj.vars === "object") ? (obj.vars as Record<string, unknown>) : {};
  const cleanVars: Record<string, string> = {};
  for (const [k, v] of Object.entries(vars)) {
    if (typeof v === "string") cleanVars[k] = v;
  }
  return {
    theme: {
      name: obj.name,
      ...(typeof obj.description === "string" ? { description: obj.description } : {}),
      vars: cleanVars,
      colors: colors as unknown as ThemeSchema["colors"],
    },
  };
}

async function loadDir(dir: string, source: "user" | "project"): Promise<{ loaded: LoadedTheme[]; errors: string[] }> {
  const loaded: LoadedTheme[] = [];
  const errors: string[] = [];
  let entries;
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") {
      errors.push(`${dir}: ${(e as Error).message}`);
    }
    return { loaded, errors };
  }
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
    const path = join(dir, entry.name);
    try {
      const raw = await fs.readFile(path, "utf8");
      const parsed = JSON.parse(raw);
      const { theme, error } = validateTheme(parsed);
      if (error) {
        errors.push(`${path}: ${error}`);
        continue;
      }
      if (theme) {
        loaded.push({ theme: { ...theme, name: theme.name || basename(entry.name, ".json") }, source });
      }
    } catch (e) {
      errors.push(`${path}: ${(e as Error).message}`);
    }
  }
  return { loaded, errors };
}

/**
 * Discover all available themes in precedence order (earlier wins on name collision):
 *   1. Project-local `.oni/themes/*.json` (when cwd is supplied)
 *   2. User-global `<configRoot>/themes/*.json`
 *   3. Built-in dark + light
 */
export async function loadThemes(opts: { cwd?: string; configRoot?: string } = {}): Promise<ThemeIndex> {
  const configRoot = opts.configRoot ?? getConfig().configRoot;
  const themes = new Map<string, LoadedTheme>();
  const errors: string[] = [];

  if (opts.cwd) {
    const projectDir = join(opts.cwd, ".oni", "themes");
    const { loaded, errors: e1 } = await loadDir(projectDir, "project");
    errors.push(...e1);
    for (const entry of loaded) {
      if (!themes.has(entry.theme.name)) themes.set(entry.theme.name, entry);
    }
  }

  const userDir = join(configRoot, "themes");
  const { loaded: userLoaded, errors: userErrors } = await loadDir(userDir, "user");
  errors.push(...userErrors);
  for (const entry of userLoaded) {
    if (!themes.has(entry.theme.name)) themes.set(entry.theme.name, entry);
  }

  for (const [name, theme] of Object.entries(BUILTIN_THEMES)) {
    if (!themes.has(name)) themes.set(name, { theme, source: "builtin" });
  }

  return { themes, errors };
}

export { BUILTIN_THEMES, COLOR_KEYS } from "./builtins.js";

export type ThemeWatcher = {
  close(): Promise<void>;
};

export type WatchOptions = {
  cwd?: string;
  configRoot?: string;
  debounceMs?: number;
  onChange: (index: ThemeIndex) => void;
};

/**
 * Watch theme directories for changes. On any add/change/unlink inside
 * `<configRoot>/themes/` or `<cwd>/.oni/themes/`, reloads the full index
 * and invokes onChange with the fresh snapshot.
 */
export async function watchThemes(opts: WatchOptions): Promise<ThemeWatcher> {
  const { default: chokidar } = await import("chokidar");
  const dirs: string[] = [];
  if (opts.cwd) dirs.push(join(opts.cwd, ".oni", "themes"));
  if (opts.configRoot) dirs.push(join(opts.configRoot, "themes"));

  // `usePolling: true` keeps file-watch deterministic across Windows/macOS/
  // Linux — chokidar's native-event backend can miss adds on Windows when
  // the test (or user) writes a file within ~1s of calling watch(). Polling
  // is slightly heavier (one stat call per interval) but the overhead is
  // negligible for the theme directory and eliminates the flake.
  // `usePolling: true` keeps file-watch deterministic across Windows/macOS/
  // Linux — chokidar's native-event backend can miss adds on Windows when
  // the test (or user) writes a file within ~1s of calling watch(). Polling
  // is slightly heavier (one stat call per interval) but the overhead is
  // negligible for the theme directory and eliminates the flake.
  //
  // `awaitWriteFinish` is intentionally omitted here: polling already gives
  // us stability (stat-diff confirms write completion), and awaitWriteFinish
  // introduces its own timing window that can swallow the first add event
  // on some platforms.
  const watcher = chokidar.watch(dirs, {
    ignoreInitial: true,
    usePolling: true,
    interval: 100,
  });
  // debounceMs kept in the signature for backward compat; no longer tuning
  // chokidar directly (polling interval is the new stability knob).
  void (opts.debounceMs ?? 150);

  const trigger = async () => {
    const index = await loadThemes({
      ...(opts.cwd ? { cwd: opts.cwd } : {}),
      ...(opts.configRoot ? { configRoot: opts.configRoot } : {}),
    });
    opts.onChange(index);
  };
  watcher.on("add", () => void trigger());
  watcher.on("change", () => void trigger());
  watcher.on("unlink", () => void trigger());

  // Await chokidar's initial scan before returning. With `usePolling: true`,
  // `ready` is authoritative — it fires after the first poll cycle
  // completes, so events are guaranteed to be delivered afterward. Without
  // this await, tests that write a file immediately after calling
  // watchThemes() race the initial scan and the add event is dropped.
  await new Promise<void>((resolve, reject) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      resolve();
    };
    watcher.once("ready", done);
    watcher.once("error", (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
    // 5s fallback — polling with a 100ms interval scanning an empty or
    // small theme dir is sub-second on every platform we care about.
    setTimeout(done, 5000);
  });

  return { async close() { await watcher.close(); } };
}
