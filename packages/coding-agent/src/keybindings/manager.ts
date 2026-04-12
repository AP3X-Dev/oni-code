import { promises as fs } from "node:fs";
import { DEFAULT_BINDINGS, LEGACY_NAME_MIGRATIONS, RESERVED_IDS, type Binding } from "./default.js";

export type KeybindingMap = Record<string, string[]>;

export type LoadResult = {
  bindings: KeybindingMap;
  errors: string[];
  /** Legacy ids that were migrated to their namespaced equivalents. */
  migrated: Array<{ from: string; to: string }>;
  /** Extension overrides that were rejected because they touched a RESERVED id. */
  rejectedReservedOverrides: string[];
};

export type LoadOptions = {
  /** When true, overrides targeting RESERVED_IDS are rejected (extension context). */
  extensionContext?: boolean;
};

function defaultsAsMap(): KeybindingMap {
  const out: KeybindingMap = {};
  for (const b of DEFAULT_BINDINGS) out[b.id] = [...b.keys];
  return out;
}

function coerceKeys(raw: unknown): string[] {
  if (Array.isArray(raw)) return raw.filter((x): x is string => typeof x === "string");
  if (typeof raw === "string") return [raw];
  return [];
}

/**
 * Merge user overrides over defaults. Legacy flat ids get rewritten to their
 * namespaced equivalents before merge. In extension context, RESERVED_IDS
 * cannot be overridden — violations are surfaced via `rejectedReservedOverrides`.
 */
export function mergeOverrides(
  overrides: Record<string, unknown>,
  opts: LoadOptions = {},
): Omit<LoadResult, "errors"> {
  const bindings = defaultsAsMap();
  const migrated: Array<{ from: string; to: string }> = [];
  const rejected: string[] = [];
  for (const [rawId, rawKeys] of Object.entries(overrides)) {
    const id = LEGACY_NAME_MIGRATIONS[rawId] ?? rawId;
    if (id !== rawId) migrated.push({ from: rawId, to: id });
    if (opts.extensionContext && RESERVED_IDS.has(id)) {
      rejected.push(id);
      continue;
    }
    bindings[id] = coerceKeys(rawKeys);
  }
  return { bindings, migrated, rejectedReservedOverrides: rejected };
}

/**
 * Load the user's keybindings.json (or any path). Missing file → defaults.
 * Malformed JSON / non-object content → defaults + drainable error.
 */
export async function loadKeybindings(
  path: string,
  opts: LoadOptions = {},
): Promise<LoadResult> {
  const errors: string[] = [];
  let overrides: Record<string, unknown> = {};
  try {
    const raw = await fs.readFile(path, "utf8");
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        overrides = parsed as Record<string, unknown>;
      } else {
        errors.push(`${path}: expected a JSON object`);
      }
    } catch (e) {
      errors.push(`${path}: malformed JSON — ${(e as Error).message}`);
    }
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") {
      errors.push(`${path}: ${(e as Error).message}`);
    }
  }
  const merged = mergeOverrides(overrides, opts);
  return { ...merged, errors };
}

/** Thin immutable view over the merged bindings. */
export class KeybindingManager {
  private readonly map: KeybindingMap;

  constructor(bindings: KeybindingMap) {
    this.map = { ...bindings };
  }

  keysFor(id: string): string[] {
    return [...(this.map[id] ?? [])];
  }

  /** Every id (including defaults that may have no keys bound). */
  ids(): string[] {
    return Object.keys(this.map).sort();
  }

  /** Render as markdown for `/help`. */
  renderHelp(): string {
    const rows = Object.entries(this.map)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([id, keys]) => `  ${id.padEnd(38, " ")} ${keys.join(", ") || "(unbound)"}`);
    return rows.join("\n");
  }
}

export { DEFAULT_BINDINGS, LEGACY_NAME_MIGRATIONS, RESERVED_IDS };
export type { Binding };
