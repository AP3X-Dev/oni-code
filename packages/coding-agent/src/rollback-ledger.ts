import { promises as fs } from "node:fs";

/**
 * Rollback ledger (S02). Per-turn, per-agent append-only record of file
 * mutations made by `edit_file` and `write_file`. The tool-executor triggers
 * `replay()` when a post-edit verification command fails (auto-rollback) or
 * when the `rollback_turn` RPC is invoked.
 *
 * Design invariants (PRP §Architecture Preferences):
 *   - The ledger is a dumb append-log. No "should I snapshot?" logic lives
 *     here; the Edit/Write tools decide whether to append.
 *   - Storage is in-memory only. Pre-images can be MB-sized; they are NOT
 *     persisted to the SessionStore or the Pregel checkpointer. Only the
 *     rollback-summary event survives (persisted by the tool-executor as a
 *     `rollback` session entry).
 *   - Per-file cap (`maxBytesPerFile`, default 10 MiB) is enforced at append
 *     time: over-cap entries are flagged and SKIPPED at replay. The edit
 *     still proceeds (the ledger never vetoes a mutation); it simply cannot
 *     be rolled back. Consumers are expected to surface the flag.
 *   - Closure pattern (pure function over internal state), matching S01's
 *     `createLoopDetector`.
 */

export type LedgerEntry = {
  agent_id: string;
  turn_index: number;
  tool: "edit_file" | "write_file";
  /** Absolute path to the mutated file. */
  path: string;
  encoding: BufferEncoding | "binary" | "absent";
  /** Pre-mutation bytes; null when the file was absent before the write. */
  pre_image: Buffer | null;
  /** Pre-mutation mtime (ms since epoch); null when the file was absent. */
  pre_mtime: number | null;
  /** Append-time wall clock. */
  at: Date;
  /**
   * Set when `pre_image.length > maxBytesPerFile`. `pre_image` is nulled
   * for memory safety; `replay()` skips these entries and returns them via
   * the per-file event/log path (the tool-executor emits a warning).
   */
  over_cap?: true;
};

export type LedgerAppendInput = Omit<LedgerEntry, "at">;

export interface RollbackLedger {
  append(entry: LedgerAppendInput): void;
  /**
   * Revert all entries matching (agent_id, turn_index) in newest-first
   * order. Returns the list of paths actually restored (over-cap entries
   * are excluded). Silently tolerates missing-entry cases (returns []).
   */
  replay(agent_id: string, turn_index: number): Promise<string[]>;
  /**
   * Surgical clear. With both args, only matching entries removed. With no
   * args, the ledger is emptied (runtime teardown).
   */
  clear(agent_id?: string, turn_index?: number): void;
  size(): number;
  entriesFor(agent_id: string, turn_index: number): ReadonlyArray<LedgerEntry>;
}

export type RollbackLedgerOpts = {
  /** Per-file pre-image cap in bytes. Default 10 MiB. */
  maxBytesPerFile?: number;
};

const DEFAULT_MAX_BYTES_PER_FILE = 10 * 1024 * 1024;

export function createRollbackLedger(opts: RollbackLedgerOpts = {}): RollbackLedger {
  const maxBytesPerFile = opts.maxBytesPerFile ?? DEFAULT_MAX_BYTES_PER_FILE;
  const entries: LedgerEntry[] = [];

  const append = (input: LedgerAppendInput): void => {
    const overCap =
      input.pre_image !== null && input.pre_image.length > maxBytesPerFile;
    const entry: LedgerEntry = {
      ...input,
      pre_image: overCap ? null : input.pre_image,
      at: new Date(),
      ...(overCap ? { over_cap: true as const } : {}),
    };
    entries.push(entry);
  };

  const matches = (e: LedgerEntry, agent_id: string, turn_index: number): boolean =>
    e.agent_id === agent_id && e.turn_index === turn_index;

  const entriesFor = (agent_id: string, turn_index: number): ReadonlyArray<LedgerEntry> =>
    entries.filter((e) => matches(e, agent_id, turn_index));

  const replay = async (agent_id: string, turn_index: number): Promise<string[]> => {
    const restored: string[] = [];
    // Newest-first so overlapping edits peel back in reverse order.
    const matching = entries.filter((e) => matches(e, agent_id, turn_index));
    for (let i = matching.length - 1; i >= 0; i--) {
      const entry = matching[i]!;
      if (entry.over_cap) continue;
      try {
        if (entry.encoding === "absent" || entry.pre_image === null) {
          // File was absent before the write — revert by unlinking.
          await fs.unlink(entry.path).catch((e) => {
            if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
          });
          restored.push(entry.path);
        } else {
          await fs.writeFile(entry.path, entry.pre_image);
          if (entry.pre_mtime !== null) {
            // Best-effort mtime restore; a filesystem that refuses utimes
            // (read-only mount, permissions) must not fail the rollback.
            try {
              const sec = entry.pre_mtime / 1000;
              await fs.utimes(entry.path, sec, sec);
            } catch {
              /* best-effort */
            }
          }
          restored.push(entry.path);
        }
      } catch {
        /* best-effort — replay continues past individual failures */
      }
    }
    return restored;
  };

  const clear = (agent_id?: string, turn_index?: number): void => {
    if (agent_id === undefined || turn_index === undefined) {
      entries.length = 0;
      return;
    }
    for (let i = entries.length - 1; i >= 0; i--) {
      if (matches(entries[i]!, agent_id, turn_index)) entries.splice(i, 1);
    }
  };

  const size = (): number => entries.length;

  return { append, replay, clear, size, entriesFor };
}
