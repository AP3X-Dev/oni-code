import { promises as fs } from "node:fs";

/**
 * Per-realpath serialization for filesystem mutations. Concurrent write_file
 * or edit_file calls targeting the same file go through a per-path queue so
 * later callers see the earlier caller's committed bytes before they compute
 * their own.
 */
const queues = new Map<string, Promise<unknown>>();

async function realpathOrFallback(path: string): Promise<string> {
  try {
    return await fs.realpath(path);
  } catch {
    // File doesn't exist yet (first write). Key by the logical path itself.
    return path;
  }
}

export async function withFileMutex<T>(path: string, fn: () => Promise<T>): Promise<T> {
  const key = await realpathOrFallback(path);
  const prev = queues.get(key) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const tail = prev.then(() => gate);
  queues.set(key, tail);
  try {
    await prev;
    return await fn();
  } finally {
    release();
    if (queues.get(key) === tail) queues.delete(key);
  }
}

/** Test helper — not part of the public API. */
export function __resetMutationQueueForTests(): void {
  queues.clear();
}
