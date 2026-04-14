/**
 * HTTP session ownership — maps `session_id → api_key` that created it.
 *
 * This is a v0.3-ready seam. Today there are two impls:
 *   - `InMemoryOwnershipStore` — the legacy `Map<string, string>` semantics.
 *     Fine for single-process deployments where restart forgets scope.
 *   - `SqliteOwnershipStore` — durable; survives restart; the same handle
 *     can be shared across two `createHttpServer` instances (same-host
 *     multi-worker wiring). Uses `BEGIN IMMEDIATE` to serialize claims.
 *
 * v0.3 will introduce a `RedisOwnershipStore` (or similar) that allows
 * horizontal scaling across hosts. The interface stays the same.
 *
 * Why three return codes on `claim`:
 *   - `claimed`                  — first-time owner; record written
 *   - `already_owned_by_caller`  — idempotent re-claim by the same key
 *   - `owned_by_other`           — scope violation; caller denied
 * Callers turn `owned_by_other` into HTTP 403.
 */

import type Database from "better-sqlite3";

export type ClaimResult = "claimed" | "already_owned_by_caller" | "owned_by_other";

export interface SessionOwnershipStore {
  claim(session_id: string, api_key: string): ClaimResult;
  get(session_id: string): string | null;
  release(session_id: string): void;
}

/**
 * Pure in-memory store. Back-compat shim for callers that don't wire a
 * durable backend. Restart loses all ownership records — known limitation.
 */
export class InMemoryOwnershipStore implements SessionOwnershipStore {
  private readonly owners = new Map<string, string>();

  claim(session_id: string, api_key: string): ClaimResult {
    const existing = this.owners.get(session_id);
    if (existing === undefined) {
      this.owners.set(session_id, api_key);
      return "claimed";
    }
    return existing === api_key ? "already_owned_by_caller" : "owned_by_other";
  }

  get(session_id: string): string | null {
    return this.owners.get(session_id) ?? null;
  }

  release(session_id: string): void {
    this.owners.delete(session_id);
  }
}

/**
 * SQLite-backed store. The schema migration is owned by `SessionStore`
 * (co-located so deploys stay single-file). Wrap claims in
 * `BEGIN IMMEDIATE` so concurrent claims from two processes sharing the
 * same file serialize correctly.
 */
export class SqliteOwnershipStore implements SessionOwnershipStore {
  private readonly insertStmt: Database.Statement;
  private readonly getStmt: Database.Statement;
  private readonly deleteStmt: Database.Statement;

  constructor(private readonly db: Database.Database) {
    this.insertStmt = db.prepare(
      `INSERT INTO http_session_ownership (session_id, api_key, claimed_at)
       VALUES (?, ?, ?)`,
    );
    this.getStmt = db.prepare(
      `SELECT api_key FROM http_session_ownership WHERE session_id = ?`,
    );
    this.deleteStmt = db.prepare(
      `DELETE FROM http_session_ownership WHERE session_id = ?`,
    );
  }

  claim(session_id: string, api_key: string): ClaimResult {
    const tx = this.db.transaction((): ClaimResult => {
      const row = this.getStmt.get(session_id) as { api_key: string } | undefined;
      if (row) {
        return row.api_key === api_key ? "already_owned_by_caller" : "owned_by_other";
      }
      this.insertStmt.run(session_id, api_key, Date.now());
      return "claimed";
    });
    return tx.immediate();
  }

  get(session_id: string): string | null {
    const row = this.getStmt.get(session_id) as { api_key: string } | undefined;
    return row?.api_key ?? null;
  }

  release(session_id: string): void {
    this.deleteStmt.run(session_id);
  }
}
