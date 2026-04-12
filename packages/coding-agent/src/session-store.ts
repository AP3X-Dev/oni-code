import { dirname } from "node:path";
import { mkdirSync } from "node:fs";
import { randomUUID } from "node:crypto";
import Database from "better-sqlite3";
import type { SessionEntry, SessionEntryKind, SessionMeta } from "./types.js";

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
      CREATE INDEX IF NOT EXISTS session_entries_parent
        ON session_entries(parent_id);
      CREATE INDEX IF NOT EXISTS sessions_updated_at
        ON sessions(updated_at);
    `);
  }

  close(): void {
    this.db.close();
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

  /** All entries for a thread, oldest-first. */
  entries(thread_id: string): SessionEntry[] {
    const rows = this.db
      .prepare(
        `SELECT id, thread_id, parent_id, kind, payload_json, created_at
           FROM session_entries
          WHERE thread_id = ?
          ORDER BY created_at ASC, id ASC`,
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
      // Identify abandoned entries: on this thread, created after the target,
      // whose ancestor chain does NOT include the target.
      const all = this.entries(thread_id);
      const targetEntry = all.find((e) => e.id === target_entry_id);
      if (!targetEntry) throw new Error(`entry "${target_entry_id}" not found`);

      const ancestorOfNewLeaf = new Set<string>();
      for (const e of this.pathFromRoot(target_entry_id)) ancestorOfNewLeaf.add(e.id);

      const abandoned = all.filter(
        (e) => e.created_at > targetEntry.created_at && !ancestorOfNewLeaf.has(e.id),
      );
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
}
