import { dirname } from "node:path";
import { mkdirSync } from "node:fs";
import { randomUUID } from "node:crypto";
import Database from "better-sqlite3";
import type {
  InterruptedTurnReport,
  QueuedItem,
  SessionEntry,
  SessionEntryKind,
  SessionMeta,
} from "./types.js";
import {
  SqliteOwnershipStore,
  type SessionOwnershipStore,
} from "./http/ownership-store.js";

export type SessionCreateInput = {
  id?: string;
  cwd: string;
  model: string;
  firstUserMessage?: string;
};

export type AppendEntryInput = {
  thread_id: string;
  parent_id: string | null;
  kind: SessionEntryKind;
  payload: Record<string, unknown>;
};

export type NavigateOptions = {
  summarize?: boolean;
  /** Called when summarize=true. Receives the entries being abandoned and returns a summary string. */
  summaryProvider?: (abandoned: SessionEntry[]) => Promise<string>;
};

export type ForkOptions = {
  /** Optional async summary for the BranchSummary entry injected on the new thread. */
  summaryProvider?: (pathEntries: SessionEntry[]) => Promise<string>;
};

/** Pull the first 6 whitespace-separated words from a user message. */
export function deriveSessionName(firstUserMessage: string | undefined): string {
  if (!firstUserMessage) return "untitled";
  const words = firstUserMessage.trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return "untitled";
  return words.slice(0, 6).join(" ");
}

type SessionRow = {
  id: string;
  name: string;
  cwd: string;
  model: string;
  message_count: number;
  created_at: number;
  updated_at: number;
  leaf_entry_id: string | null;
};

type EntryRow = {
  id: string;
  thread_id: string;
  parent_id: string | null;
  kind: string;
  payload_json: string;
  created_at: number;
};

function rowToMeta(row: SessionRow): SessionMeta {
  return {
    id: row.id,
    name: row.name,
    cwd: row.cwd,
    model: row.model,
    message_count: row.message_count,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

function rowToEntry(row: EntryRow): SessionEntry {
  return {
    id: row.id,
    thread_id: row.thread_id,
    parent_id: row.parent_id,
    kind: row.kind as SessionEntryKind,
    payload: JSON.parse(row.payload_json) as Record<string, unknown>,
    created_at: row.created_at,
  };
}

/**
 * Session index + entry tree backed by SQLite (alongside the graph
 * checkpointer's own tables in the same DB file).
 *
 * Divergence from PRP §5 (see advisor-log entry "leaf_entry_id column"):
 * the sessions table carries a nullable `leaf_entry_id` column so
 * navigateTree() has a stable place to persist the current leaf pointer.
 */
export class SessionStore {
  private readonly db: Database.Database;

  constructor(dbPath: string) {
    mkdirSync(dirname(dbPath), { recursive: true });
    this.db = new Database(dbPath);
    this.db.pragma("journal_mode = WAL");
    this.db.pragma("foreign_keys = ON");
    this.migrate();
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        cwd TEXT NOT NULL,
        model TEXT NOT NULL,
        message_count INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        leaf_entry_id TEXT
      );

      CREATE TABLE IF NOT EXISTS session_entries (
        id TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL,
        parent_id TEXT REFERENCES session_entries(id) ON DELETE SET NULL,
        kind TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        FOREIGN KEY(thread_id) REFERENCES sessions(id) ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS session_entries_thread
        ON session_entries(thread_id);
      CREATE INDEX IF NOT EXISTS session_entries_thread_kind
        ON session_entries(thread_id, kind);
      CREATE INDEX IF NOT EXISTS session_entries_parent
        ON session_entries(parent_id);
      CREATE INDEX IF NOT EXISTS sessions_updated_at
        ON sessions(updated_at);

      CREATE TABLE IF NOT EXISTS http_session_ownership (
        session_id TEXT PRIMARY KEY,
        api_key TEXT NOT NULL,
        claimed_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS http_session_ownership_key
        ON http_session_ownership(api_key);
    `);
  }

  close(): void {
    this.db.close();
  }

  /**
   * Produce a `SessionOwnershipStore` backed by this store's SQLite handle.
   * Wiring hint: construct once per process and pass to `createHttpServer`.
   */
  ownershipStore(): SessionOwnershipStore {
    return new SqliteOwnershipStore(this.db);
  }

  // ------------------------------------------------------------- sessions --

  list(): SessionMeta[] {
    const rows = this.db
      .prepare(
        `SELECT id, name, cwd, model, message_count, created_at, updated_at, leaf_entry_id
         FROM sessions ORDER BY updated_at DESC, id DESC`,
      )
      .all() as SessionRow[];
    return rows.map(rowToMeta);
  }

  get(id: string): SessionMeta | null {
    const row = this.db
      .prepare(
        `SELECT id, name, cwd, model, message_count, created_at, updated_at, leaf_entry_id
         FROM sessions WHERE id = ?`,
      )
      .get(id) as SessionRow | undefined;
    return row ? rowToMeta(row) : null;
  }

  create(input: SessionCreateInput): SessionMeta {
    const id = input.id ?? randomUUID();
    const name = deriveSessionName(input.firstUserMessage);
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO sessions
           (id, name, cwd, model, message_count, created_at, updated_at, leaf_entry_id)
         VALUES (?, ?, ?, ?, 0, ?, ?, NULL)`,
      )
      .run(id, name, input.cwd, input.model, now, now);
    return this.get(id) as SessionMeta;
  }

  update(id: string, patch: Partial<Pick<SessionMeta, "name" | "model" | "message_count">>): SessionMeta {
    const existing = this.get(id);
    if (!existing) throw new Error(`session "${id}" does not exist`);
    const next = { ...existing, ...patch, updated_at: Date.now() };
    this.db
      .prepare(
        `UPDATE sessions
           SET name = ?, model = ?, message_count = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(next.name, next.model, next.message_count, next.updated_at, id);
    return this.get(id) as SessionMeta;
  }

  delete(id: string): void {
    this.db.prepare(`DELETE FROM sessions WHERE id = ?`).run(id);
  }

  // -------------------------------------------------------------- entries --

  appendEntry(input: AppendEntryInput): SessionEntry {
    const id = randomUUID();
    const now = Date.now();
    const payload = JSON.stringify(input.payload);
    const insert = this.db.prepare(
      `INSERT INTO session_entries
         (id, thread_id, parent_id, kind, payload_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    );
    const bumpSession = this.db.prepare(
      `UPDATE sessions
         SET updated_at = ?,
             message_count = CASE WHEN ? = 'message'
                                  THEN message_count + 1
                                  ELSE message_count END,
             leaf_entry_id = ?
         WHERE id = ?`,
    );
    const tx = this.db.transaction(() => {
      insert.run(id, input.thread_id, input.parent_id, input.kind, payload, now);
      bumpSession.run(now, input.kind, id, input.thread_id);
    });
    tx();

    return {
      id,
      thread_id: input.thread_id,
      parent_id: input.parent_id,
      kind: input.kind,
      payload: input.payload,
      created_at: now,
    };
  }

  /** All entries for a thread, oldest-first (insertion order via rowid). */
  entries(thread_id: string): SessionEntry[] {
    // S09 — order by rowid so same-millisecond inserts remain in insertion
    // order. Previously ORDER BY created_at ASC, id ASC which scrambled
    // within-millisecond inserts (uuid tie-break). All downstream code
    // (tree traversal, detection, queue helpers) depends on insertion order.
    const rows = this.db
      .prepare(
        `SELECT id, thread_id, parent_id, kind, payload_json, created_at
           FROM session_entries
          WHERE thread_id = ?
          ORDER BY rowid ASC`,
      )
      .all(thread_id) as EntryRow[];
    return rows.map(rowToEntry);
  }

  /** Walk from an entry up to root via parent_id. Returns root→entry order. */
  pathFromRoot(entry_id: string): SessionEntry[] {
    const out: SessionEntry[] = [];
    let cursor: string | null = entry_id;
    const getRow = this.db.prepare(
      `SELECT id, thread_id, parent_id, kind, payload_json, created_at
         FROM session_entries WHERE id = ?`,
    );
    while (cursor) {
      const row = getRow.get(cursor) as EntryRow | undefined;
      if (!row) break;
      out.push(rowToEntry(row));
      cursor = row.parent_id;
    }
    return out.reverse();
  }

  // -------------------------------------------------------- tree navigation --

  /**
   * Copy the path from root→`from_entry_id` into a new thread. A
   * `branch_summary` entry is appended at the end. The new thread inherits
   * `cwd` and `model` from the source session.
   */
  branch(source_thread_id: string, from_entry_id: string): { new_thread_id: string; entries: SessionEntry[] } {
    const source = this.get(source_thread_id);
    if (!source) throw new Error(`session "${source_thread_id}" not found`);

    const pathEntries = this.pathFromRoot(from_entry_id);
    if (pathEntries.length === 0) throw new Error(`entry "${from_entry_id}" not found`);

    const new_thread_id = randomUUID();
    const now = Date.now();

    // Rename map: old entry id → new entry id.
    const idMap = new Map<string, string>();
    for (const entry of pathEntries) idMap.set(entry.id, randomUUID());

    const insertSession = this.db.prepare(
      `INSERT INTO sessions (id, name, cwd, model, message_count, created_at, updated_at, leaf_entry_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, NULL)`,
    );
    const insertEntry = this.db.prepare(
      `INSERT INTO session_entries (id, thread_id, parent_id, kind, payload_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    );
    const countMessages = pathEntries.filter((e) => e.kind === "message").length;

    const tx = this.db.transaction(() => {
      insertSession.run(new_thread_id, `${source.name} (branch)`, source.cwd, source.model, countMessages, now, now);
      let lastNewId: string | null = null;
      for (const entry of pathEntries) {
        const newId = idMap.get(entry.id) as string;
        const newParent = entry.parent_id ? (idMap.get(entry.parent_id) ?? null) : null;
        insertEntry.run(newId, new_thread_id, newParent, entry.kind, JSON.stringify(entry.payload), entry.created_at);
        lastNewId = newId;
      }
      // Append BranchSummary linked to the last copied entry.
      const summaryId = randomUUID();
      insertEntry.run(
        summaryId,
        new_thread_id,
        lastNewId,
        "branch_summary",
        JSON.stringify({ origin_thread: source_thread_id, origin_entry: from_entry_id }),
        now,
      );
      this.db
        .prepare(`UPDATE sessions SET leaf_entry_id = ?, updated_at = ? WHERE id = ?`)
        .run(summaryId, now, new_thread_id);
    });
    tx();

    return { new_thread_id, entries: this.entries(new_thread_id) };
  }

  /**
   * Like `branch()` but awaits a summary provider; the returned summary is
   * stored on the injected `branch_summary` entry's payload.
   */
  async fork(
    source_thread_id: string,
    from_entry_id: string,
    options: ForkOptions = {},
  ): Promise<{ new_thread_id: string; entries: SessionEntry[] }> {
    const { new_thread_id } = this.branch(source_thread_id, from_entry_id);
    if (options.summaryProvider) {
      const pathEntries = this.pathFromRoot(from_entry_id);
      const summary = await options.summaryProvider(pathEntries);
      const leaf = this.get(new_thread_id)?.id;
      void leaf;
      // Replace payload on the branch_summary entry (always the most recent on the new thread).
      const leafRow = this.db
        .prepare(`SELECT leaf_entry_id FROM sessions WHERE id = ?`)
        .get(new_thread_id) as { leaf_entry_id: string | null } | undefined;
      if (leafRow?.leaf_entry_id) {
        const current = this.db
          .prepare(`SELECT payload_json FROM session_entries WHERE id = ?`)
          .get(leafRow.leaf_entry_id) as { payload_json: string } | undefined;
        const payload = {
          ...(current ? JSON.parse(current.payload_json) : {}),
          summary,
        };
        this.db
          .prepare(`UPDATE session_entries SET payload_json = ? WHERE id = ?`)
          .run(JSON.stringify(payload), leafRow.leaf_entry_id);
      }
    }
    return { new_thread_id, entries: this.entries(new_thread_id) };
  }

  /**
   * Set the leaf to a specific entry. With `summarize: true`, emit a
   * `branch_summary` entry on the thread summarizing the abandoned subtree
   * (entries created after `target_entry_id` whose ancestor was not the new
   * leaf's ancestor chain).
   */
  async navigateTree(
    thread_id: string,
    target_entry_id: string,
    options: NavigateOptions = {},
  ): Promise<{ leaf: string }> {
    const target = this.db
      .prepare(
        `SELECT id, thread_id FROM session_entries WHERE id = ? AND thread_id = ?`,
      )
      .get(target_entry_id, thread_id) as { id: string } | undefined;
    if (!target) throw new Error(`entry "${target_entry_id}" not on thread "${thread_id}"`);

    let leafId = target_entry_id;

    if (options.summarize) {
      // Identify abandoned entries by insertion order, not created_at.
      // Multiple entries can share the same millisecond timestamp; using the
      // ordered entry list preserves the actual branch history.
      const all = this.entries(thread_id);
      const targetIdx = all.findIndex((e) => e.id === target_entry_id);
      if (targetIdx === -1) throw new Error(`entry "${target_entry_id}" not found`);

      const ancestorOfNewLeaf = new Set<string>();
      for (const e of this.pathFromRoot(target_entry_id)) ancestorOfNewLeaf.add(e.id);

      const abandoned = all
        .slice(targetIdx + 1)
        .filter((e) => !ancestorOfNewLeaf.has(e.id));
      const summary = options.summaryProvider
        ? await options.summaryProvider(abandoned)
        : `abandoned ${abandoned.length} entries`;

      const summaryEntry = this.appendEntry({
        thread_id,
        parent_id: target_entry_id,
        kind: "branch_summary",
        payload: { summary, abandoned_ids: abandoned.map((e) => e.id) },
      });
      leafId = summaryEntry.id;
    }

    this.db
      .prepare(`UPDATE sessions SET leaf_entry_id = ?, updated_at = ? WHERE id = ?`)
      .run(leafId, Date.now(), thread_id);

    return { leaf: leafId };
  }

  /** Exposed for tests + diagnostics. */
  getLeaf(thread_id: string): string | null {
    const row = this.db
      .prepare(`SELECT leaf_entry_id FROM sessions WHERE id = ?`)
      .get(thread_id) as { leaf_entry_id: string | null } | undefined;
    return row?.leaf_entry_id ?? null;
  }

  // ------------------------------------------------------------------- S09 --

  /**
   * S09 — enumerate every known thread id. Used by
   * `detectInterruptedTurns({})` (no thread_id = scan all threads).
   */
  listThreadIds(): string[] {
    const rows = this.db
      .prepare(`SELECT id FROM sessions ORDER BY created_at ASC, id ASC`)
      .all() as Array<{ id: string }>;
    return rows.map((r) => r.id);
  }

  /**
   * S09 — active queue state for a thread, reconstructed from the append-only
   * `queue_enqueue` / `queue_drain` entries. Active = enqueued minus drained
   * by `item_id`, preserving enqueue order.
   */
  getActiveQueue(
    thread_id: string,
    queue: "steering" | "follow_up",
  ): QueuedItem[] {
    // Use rowid ordering so insertion order is preserved even when multiple
    // entries share a created_at millisecond (uuid tie-break in `entries()`
    // scrambles order within-millisecond).
    const rows = this.db
      .prepare(
        `SELECT id, thread_id, parent_id, kind, payload_json, created_at
           FROM session_entries
          WHERE thread_id = ? AND (kind = 'queue_enqueue' OR kind = 'queue_drain')
          ORDER BY rowid ASC`,
      )
      .all(thread_id) as EntryRow[];
    const entries = rows.map(rowToEntry);
    const enqueued = new Map<string, QueuedItem>();
    const drained = new Set<string>();
    for (const e of entries) {
      if (e.kind === "queue_enqueue") {
        if (e.payload.queue !== queue) continue;
        const id = typeof e.payload.item_id === "string" ? e.payload.item_id : "";
        const text = typeof e.payload.text === "string" ? e.payload.text : "";
        if (!id) continue;
        const enqueued_at =
          typeof e.payload.enqueued_at === "number"
            ? (e.payload.enqueued_at as number)
            : e.created_at;
        // Insertion order into Map preserves first-enqueue order.
        if (!enqueued.has(id)) {
          enqueued.set(id, { id, text, enqueued_at });
        }
      } else if (e.kind === "queue_drain") {
        if (e.payload.queue !== queue) continue;
        const ids = Array.isArray(e.payload.drained_item_ids)
          ? (e.payload.drained_item_ids as unknown[])
          : [];
        for (const id of ids) {
          if (typeof id === "string") drained.add(id);
        }
      }
    }
    const out: QueuedItem[] = [];
    for (const [id, item] of enqueued) {
      if (!drained.has(id)) out.push(item);
    }
    return out;
  }

  /**
   * S09 — most-recent `checkpoint` SessionEntry for a thread, or null when
   * no checkpoint has been written yet.
   */
  getLastCheckpoint(thread_id: string): SessionEntry | null {
    const row = this.db
      .prepare(
        `SELECT id, thread_id, parent_id, kind, payload_json, created_at
           FROM session_entries
          WHERE thread_id = ? AND kind = 'checkpoint'
          ORDER BY rowid DESC
          LIMIT 1`,
      )
      .get(thread_id) as EntryRow | undefined;
    return row ? rowToEntry(row) : null;
  }

  /**
   * S09 — lookup a past `tool_call` (persisted inside a `message` entry
   * whose payload.content is an array carrying a `tool_use` block) by its
   * `tool_use_id`. Returns the original SessionEntry so resume's
   * `retry_tool` strategy can re-extract `name` + `input` for re-invocation.
   */
  getToolCallByUseId(thread_id: string, tool_use_id: string): SessionEntry | null {
    const needle = `"id":${JSON.stringify(tool_use_id)}`;
    const rows = this.db
      .prepare(
        `SELECT id, thread_id, parent_id, kind, payload_json, created_at
           FROM session_entries
          WHERE thread_id = ? AND kind = 'message' AND instr(payload_json, ?) > 0
          ORDER BY rowid ASC`,
      )
      .all(thread_id, needle) as EntryRow[];
    for (const row of rows) {
      const e = rowToEntry(row);
      const content = e.payload.content;
      if (!Array.isArray(content)) continue;
      for (const block of content) {
        if (
          block &&
          typeof block === "object" &&
          (block as Record<string, unknown>).type === "tool_use" &&
          (block as Record<string, unknown>).id === tool_use_id
        ) {
          return e;
        }
      }
    }
    return null;
  }

  /**
   * S09 — scan threads for orphan tool_calls without a matching tool_result
   * inside the most recent turn. A turn is bounded by the most recent
   * `custom {type:"turn_start"}` SessionEntry; if the turn has a subsequent
   * `halt` or `custom {type:"turn_end"}`, it is considered terminated and
   * skipped. Multi-orphan turns get `multi_orphan: true` and the caller is
   * expected to surface `EINTERRUPTED_MULTI_ORPHAN`.
   */
  detectInterruptedTurns(opts: { thread_id?: string } = {}): InterruptedTurnReport[] {
    const threads = opts.thread_id ? [opts.thread_id] : this.listThreadIds();
    const out: InterruptedTurnReport[] = [];
    for (const tid of threads) {
      const entries = this.entries(tid);
      // Find the most recent `turn_start` index.
      let turnStartIdx = -1;
      for (let i = entries.length - 1; i >= 0; i--) {
        const e = entries[i];
        if (!e) continue;
        if (
          e.kind === "custom" &&
          (e.payload as Record<string, unknown>).type === "turn_start"
        ) {
          turnStartIdx = i;
          break;
        }
      }
      if (turnStartIdx === -1) continue;
      const turnEntries = entries.slice(turnStartIdx);
      // Terminated? turn_end or halt after turn_start = clean termination.
      const terminated = turnEntries.some(
        (e) =>
          e.kind === "halt" ||
          (e.kind === "custom" &&
            (e.payload as Record<string, unknown>).type === "turn_end"),
      );
      if (terminated) continue;

      // Collect tool_use calls + tool_result ids within the turn.
      type CallInfo = {
        id: string;
        name: string;
        args: Record<string, unknown> | undefined;
      };
      const calls: CallInfo[] = [];
      const results = new Set<string>();
      for (const e of turnEntries) {
        if (e.kind !== "message") continue;
        const content = e.payload.content;
        if (Array.isArray(content)) {
          for (const block of content) {
            if (!block || typeof block !== "object") continue;
            const b = block as Record<string, unknown>;
            if (b.type === "tool_use" && typeof b.id === "string") {
              calls.push({
                id: b.id,
                name: typeof b.name === "string" ? b.name : "",
                args:
                  typeof b.input === "object" && b.input !== null
                    ? (b.input as Record<string, unknown>)
                    : undefined,
              });
            } else if (b.type === "tool_result" && typeof b.tool_use_id === "string") {
              results.add(b.tool_use_id);
            }
          }
        } else if (typeof content === "string") {
          // Tool-role message persisted with `tool_call_id` field (tool-executor path).
          const toolCallId = (e.payload as Record<string, unknown>).tool_call_id;
          if (typeof toolCallId === "string" && (e.payload as Record<string, unknown>).role === "tool") {
            results.add(toolCallId);
          }
        }
      }
      const orphans = calls.filter((c) => !results.has(c.id));
      if (orphans.length === 0) continue;

      // Extract agent_id + turn_index from the turn_start payload if present.
      const turnStartEntry = entries[turnStartIdx]!;
      const tsPayload = turnStartEntry.payload as Record<string, unknown>;
      const agent_id =
        (typeof tsPayload.agent_id === "string" && tsPayload.agent_id) ||
        this._mostRecentAgentId(turnEntries) ||
        "";
      const turn_index =
        typeof tsPayload.turn_index === "number" ? (tsPayload.turn_index as number) : 0;

      const lastCheckpoint = this.getLastCheckpoint(tid);
      const last_checkpoint_at =
        lastCheckpoint &&
        typeof (lastCheckpoint.payload as Record<string, unknown>).created_at === "number"
          ? ((lastCheckpoint.payload as Record<string, unknown>).created_at as number)
          : lastCheckpoint?.created_at ?? null;

      // Enqueued-since-last-checkpoint: walk entries AFTER the checkpoint
      // (or from the start) and collect queue_enqueue items whose ids are not
      // yet drained.
      const sinceIdx = lastCheckpoint
        ? entries.findIndex((e) => e.id === lastCheckpoint.id) + 1
        : 0;
      const afterCheckpoint = entries.slice(sinceIdx);
      const draftEnq = new Map<string, QueuedItem>();
      const draftDrained = new Set<string>();
      for (const e of afterCheckpoint) {
        if (e.kind === "queue_enqueue") {
          const id = typeof e.payload.item_id === "string" ? e.payload.item_id : "";
          if (!id) continue;
          const text = typeof e.payload.text === "string" ? e.payload.text : "";
          const enqueued_at =
            typeof e.payload.enqueued_at === "number"
              ? (e.payload.enqueued_at as number)
              : e.created_at;
          if (!draftEnq.has(id)) draftEnq.set(id, { id, text, enqueued_at });
        } else if (e.kind === "queue_drain") {
          const ids = Array.isArray(e.payload.drained_item_ids)
            ? (e.payload.drained_item_ids as unknown[])
            : [];
          for (const id of ids) if (typeof id === "string") draftDrained.add(id);
        }
      }
      const enqueued_messages_since_checkpoint: QueuedItem[] = [];
      for (const [id, item] of draftEnq) {
        if (!draftDrained.has(id)) enqueued_messages_since_checkpoint.push(item);
      }

      if (orphans.length > 1) {
        const first = orphans[0]!;
        out.push({
          thread_id: tid,
          agent_id,
          turn_index,
          orphan_tool_call_id: first.id,
          orphan_tool_name: first.name,
          ...(first.args !== undefined ? { orphan_tool_args: first.args } : {}),
          last_checkpoint_id: lastCheckpoint?.id ?? null,
          last_checkpoint_at,
          enqueued_messages_since_checkpoint,
          multi_orphan: true,
        });
        continue;
      }
      const orphan = orphans[0]!;
      out.push({
        thread_id: tid,
        agent_id,
        turn_index,
        orphan_tool_call_id: orphan.id,
        orphan_tool_name: orphan.name,
        ...(orphan.args !== undefined ? { orphan_tool_args: orphan.args } : {}),
        last_checkpoint_id: lastCheckpoint?.id ?? null,
        last_checkpoint_at,
        enqueued_messages_since_checkpoint,
      });
    }
    return out;
  }

  // -------------------------------------------------------------- S12a lineage --

  /**
   * S12a — direct child thread ids of a parent thread. A subagent registers
   * itself by appending a `thread_create` SessionEntry on the PARENT thread
   * with payload `{ thread_id, parent_thread_id, agent_id, parent_agent_id,
   * agent_role, created_at }`. This helper extracts the child thread ids
   * from those entries.
   */
  listChildThreads(parent_thread_id: string): string[] {
    const rows = this.db
      .prepare(
        `SELECT payload_json
           FROM session_entries
          WHERE thread_id = ? AND kind = 'thread_create'
          ORDER BY rowid ASC`,
      )
      .all(parent_thread_id) as Array<{ payload_json: string }>;
    const out: string[] = [];
    const seen = new Set<string>();
    for (const r of rows) {
      try {
        const p = JSON.parse(r.payload_json) as Record<string, unknown>;
        const tid = p.thread_id;
        if (typeof tid === "string" && !seen.has(tid)) {
          seen.add(tid);
          out.push(tid);
        }
      } catch {
        // Malformed payload — skip defensively.
      }
    }
    return out;
  }

  /**
   * S12a — walk descendant agent_ids via SQL recursive CTE on `thread_create`
   * entries. Returns `[self, direct children, their children, ...]` in
   * breadth-first traversal order. Depth capped at 10 to defend against
   * pathological / cyclic data. Always includes the seed `agent_id` as the
   * first element, even if unknown.
   */
  walkAgentLineage(agent_id: string): string[] {
    const rows = this.db
      .prepare(
        `
        WITH RECURSIVE lineage(agent_id, depth) AS (
          SELECT ? AS agent_id, 0 AS depth
          UNION ALL
          SELECT json_extract(e.payload_json, '$.agent_id') AS agent_id, lineage.depth + 1
          FROM session_entries e
          JOIN lineage
            ON json_extract(e.payload_json, '$.parent_agent_id') = lineage.agent_id
          WHERE e.kind = 'thread_create'
            AND lineage.depth < 10
            AND json_extract(e.payload_json, '$.agent_id') IS NOT NULL
        )
        SELECT DISTINCT agent_id FROM lineage WHERE agent_id IS NOT NULL
        `,
      )
      .all(agent_id) as Array<{ agent_id: string | null }>;
    const out: string[] = [];
    const seen = new Set<string>();
    // Seed first for deterministic ordering.
    seen.add(agent_id);
    out.push(agent_id);
    for (const r of rows) {
      if (r.agent_id && !seen.has(r.agent_id)) {
        seen.add(r.agent_id);
        out.push(r.agent_id);
      }
    }
    return out;
  }

  /** Best-effort: walk turn entries newest-first to find a message carrying agent_id. */
  private _mostRecentAgentId(turnEntries: SessionEntry[]): string | null {
    for (let i = turnEntries.length - 1; i >= 0; i--) {
      const e = turnEntries[i];
      if (!e) continue;
      const aid = (e.payload as Record<string, unknown>).agent_id;
      if (typeof aid === "string" && aid.length > 0) return aid;
    }
    return null;
  }
}
