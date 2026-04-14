/**
 * SessionOwnershipStore — persistence, idempotency, multi-instance.
 *
 * Regressions guarded:
 *   - Restart-hijack: key A claims sess-1; process dies; fresh instance
 *     opens the same DB file; key B cannot hijack sess-1.
 *   - Cross-instance: two `SqliteOwnershipStore` instances sharing a
 *     single `Database` handle serialize claims.
 *   - Idempotency: same-key re-claim returns `already_owned_by_caller`.
 */

import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import {
  InMemoryOwnershipStore,
  SqliteOwnershipStore,
} from "../../src/http/ownership-store.js";
import { SessionStore } from "../../src/session-store.js";

const tmpDirs: string[] = [];
afterEach(() => {
  for (const d of tmpDirs.splice(0)) {
    try { rmSync(d, { recursive: true, force: true }); } catch { /* */ }
  }
});

function makeTempFile(): string {
  const dir = mkdtempSync(join(tmpdir(), "ownership-"));
  tmpDirs.push(dir);
  return join(dir, "session.sqlite");
}

describe("InMemoryOwnershipStore", () => {
  it("claim then get returns the claiming key", () => {
    const store = new InMemoryOwnershipStore();
    expect(store.claim("sess-1", "key-A")).toBe("claimed");
    expect(store.get("sess-1")).toBe("key-A");
  });

  it("same-key re-claim is idempotent", () => {
    const store = new InMemoryOwnershipStore();
    store.claim("sess-1", "key-A");
    expect(store.claim("sess-1", "key-A")).toBe("already_owned_by_caller");
  });

  it("foreign-key claim is rejected", () => {
    const store = new InMemoryOwnershipStore();
    store.claim("sess-1", "key-A");
    expect(store.claim("sess-1", "key-B")).toBe("owned_by_other");
    expect(store.get("sess-1")).toBe("key-A");  // owner unchanged
  });

  it("release lets a new claim succeed", () => {
    const store = new InMemoryOwnershipStore();
    store.claim("sess-1", "key-A");
    store.release("sess-1");
    expect(store.get("sess-1")).toBeNull();
    expect(store.claim("sess-1", "key-B")).toBe("claimed");
  });
});

describe("SqliteOwnershipStore", () => {
  it("persists across SessionStore reopen (restart regression)", () => {
    const dbPath = makeTempFile();
    // First process lifetime.
    const store1 = new SessionStore(dbPath);
    store1.ownershipStore().claim("sess-1", "key-A");
    store1.close();

    // New process opens the same file.
    const store2 = new SessionStore(dbPath);
    const owner = store2.ownershipStore().get("sess-1");
    expect(owner).toBe("key-A");
    // A fresh "key-B" claim on the same id returns owned_by_other,
    // because the prior ownership survived the restart.
    expect(store2.ownershipStore().claim("sess-1", "key-B")).toBe("owned_by_other");
    store2.close();
  });

  it("two SqliteOwnershipStore instances on a shared Database serialize claims", () => {
    // Shared handle — models the intra-process multi-worker shape.
    const dbPath = makeTempFile();
    const store = new SessionStore(dbPath);
    const shared: Database.Database = (store as unknown as { db: Database.Database }).db;
    const a = new SqliteOwnershipStore(shared);
    const b = new SqliteOwnershipStore(shared);

    expect(a.claim("sess-shared", "key-A")).toBe("claimed");
    // Second instance sees the persisted claim.
    expect(b.get("sess-shared")).toBe("key-A");
    expect(b.claim("sess-shared", "key-B")).toBe("owned_by_other");
    store.close();
  });

  it("release + reclaim cycle", () => {
    const dbPath = makeTempFile();
    const store = new SessionStore(dbPath);
    const ownership = store.ownershipStore();
    ownership.claim("sess-1", "key-A");
    ownership.release("sess-1");
    expect(ownership.get("sess-1")).toBeNull();
    expect(ownership.claim("sess-1", "key-B")).toBe("claimed");
    store.close();
  });
});
