/**
 * S05 — `.oni/permissions.json` reader/writer.
 *
 * Schema: `{version: 1, rules: Rule[]}`. Atomic writes via temp-file + rename
 * — prevents partial-write corruption on crash or concurrent access.
 *
 * Single-writer per process: all mutations serialize through an internal
 * queue so concurrent `append`/`remove` on the same instance write in order.
 */

import { promises as fs } from "node:fs";
import { dirname } from "node:path";
import type { Rule } from "../types.js";

export interface PermissionStorage {
  load(): Promise<Rule[]>;
  append(rule: Rule): Promise<void>;
  remove(ruleId: string): Promise<boolean>;
  clear(): Promise<void>;
  /** Absolute path the storage binds to. */
  path: string;
}

const SCHEMA_VERSION = 1;

async function readRules(path: string): Promise<Rule[]> {
  try {
    const raw = await fs.readFile(path, "utf8");
    const parsed = JSON.parse(raw) as { version?: number; rules?: unknown };
    if (!parsed || typeof parsed !== "object") return [];
    const rules = Array.isArray(parsed.rules) ? (parsed.rules as Rule[]) : [];
    return rules;
  } catch (e) {
    const err = e as NodeJS.ErrnoException;
    if (err.code === "ENOENT") return [];
    // Malformed JSON, etc — treat as empty rather than crashing the session.
    return [];
  }
}

async function writeRules(path: string, rules: Rule[]): Promise<void> {
  await fs.mkdir(dirname(path), { recursive: true });
  const tmp = path + ".tmp";
  const body = JSON.stringify({ version: SCHEMA_VERSION, rules }, null, 2);
  await fs.writeFile(tmp, body, "utf8");
  await fs.rename(tmp, path);
}

export function createPermissionStorage(path: string): PermissionStorage {
  // Serialize mutations so concurrent appends don't clobber each other.
  let chain: Promise<unknown> = Promise.resolve();

  function enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const next = chain.then(() => fn());
    // Swallow rejections in the chain so one failure doesn't poison later writes.
    chain = next.catch(() => undefined);
    return next;
  }

  return {
    path,
    async load(): Promise<Rule[]> {
      return readRules(path);
    },
    async append(rule: Rule): Promise<void> {
      return enqueue(async () => {
        const existing = await readRules(path);
        existing.push(rule);
        await writeRules(path, existing);
      });
    },
    async remove(ruleId: string): Promise<boolean> {
      return enqueue(async () => {
        const existing = await readRules(path);
        const filtered = existing.filter((r) => r.id !== ruleId);
        const removed = filtered.length !== existing.length;
        if (removed) await writeRules(path, filtered);
        return removed;
      });
    },
    async clear(): Promise<void> {
      return enqueue(async () => {
        await writeRules(path, []);
      });
    },
  };
}
