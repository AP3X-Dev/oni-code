/**
 * Integration — two `createHttpServer` instances sharing a durable
 * ownership store. Key A claims a session on instance 1; key B is
 * rejected at instance 2 with 403, not 404 from the runtime lookup.
 *
 * Also covers the restart-hijack bug: shut instance 1 down, spin up
 * instance 2 on the same SQLite file, prove hijack is blocked.
 */

import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createHttpServer,
  type ApiKeySpec,
  type HttpServerHandle,
  type HttpServerPromptingRuntime,
} from "../../src/http/server.js";
import { SessionPool, type PooledEvent } from "../../src/http/session-pool.js";
import { SessionStore } from "../../src/session-store.js";

class FakeRuntime implements HttpServerPromptingRuntime {
  destroyed = false;
  isInFlight = false;
  constructor(_onEvent: (e: PooledEvent) => void) { void _onEvent; }
  async prompt(_: { text: string }): Promise<void> {}
  followUpMsg(_: string): void {}
  abort(): void {}
  async destroy(): Promise<void> { this.destroyed = true; }
}

const handles: HttpServerHandle[] = [];
const tmpDirs: string[] = [];
afterEach(async () => {
  for (const h of handles.splice(0)) await h.stop();
  for (const d of tmpDirs.splice(0)) {
    try { rmSync(d, { recursive: true, force: true }); } catch { /* */ }
  }
});

function makeTempDbPath(): string {
  const dir = mkdtempSync(join(tmpdir(), "ownership-http-"));
  tmpDirs.push(dir);
  return join(dir, "session.sqlite");
}

async function bootInstance(opts: {
  apiKeys: Array<string | ApiKeySpec>;
  store: SessionStore;
}): Promise<string> {
  const pool = new SessionPool<FakeRuntime>();
  const h = createHttpServer<FakeRuntime>({
    pool,
    apiKeys: opts.apiKeys,
    ownershipStore: opts.store.ownershipStore(),
    runtimeFactory: async ({ onEvent }) => new FakeRuntime(onEvent),
  });
  handles.push(h);
  const { port, host } = await h.start();
  return `http://${host}:${port}`;
}

describe("cross-instance ownership", () => {
  it("second instance with shared store rejects foreign-key claim on POST /v1/task", async () => {
    const dbPath = makeTempDbPath();
    const keyA: ApiKeySpec = { key: "key-A", scope: "own" };
    const keyB: ApiKeySpec = { key: "key-B", scope: "own" };

    const storeForA = new SessionStore(dbPath);
    const baseA = await bootInstance({ apiKeys: [keyA, keyB], store: storeForA });

    const r1 = await fetch(`${baseA}/v1/task`, {
      method: "POST",
      headers: { "x-api-key": keyA.key, "content-type": "application/json" },
      body: JSON.stringify({ session_id: "sess-shared", text: "go" }),
    });
    expect(r1.status).toBe(202);

    // Second instance with its own pool but the same SQLite file.
    const storeForB = new SessionStore(dbPath);
    const baseB = await bootInstance({ apiKeys: [keyA, keyB], store: storeForB });

    const r2 = await fetch(`${baseB}/v1/task`, {
      method: "POST",
      headers: { "x-api-key": keyB.key, "content-type": "application/json" },
      body: JSON.stringify({ session_id: "sess-shared", text: "hijack" }),
    });
    expect(r2.status).toBe(403);
    const body = await r2.json();
    expect(body.error).toBe("forbidden");
    expect(body.reason).toBe("session_scope");

    storeForA.close();
    storeForB.close();
  });

  it("owner-key re-claim on second instance succeeds (idempotent)", async () => {
    const dbPath = makeTempDbPath();
    const keyA: ApiKeySpec = { key: "key-A", scope: "own" };

    const storeForA = new SessionStore(dbPath);
    const baseA = await bootInstance({ apiKeys: [keyA], store: storeForA });
    await fetch(`${baseA}/v1/task`, {
      method: "POST",
      headers: { "x-api-key": keyA.key, "content-type": "application/json" },
      body: JSON.stringify({ session_id: "sess-own", text: "go" }),
    });

    const storeForB = new SessionStore(dbPath);
    const baseB = await bootInstance({ apiKeys: [keyA], store: storeForB });
    const r = await fetch(`${baseB}/v1/task`, {
      method: "POST",
      headers: { "x-api-key": keyA.key, "content-type": "application/json" },
      body: JSON.stringify({ session_id: "sess-own", text: "again" }),
    });
    // Instance B creates a fresh runtime in its own pool, but ownership
    // check passes (same key). 202 is correct.
    expect(r.status).toBe(202);

    storeForA.close();
    storeForB.close();
  });

  it("restart-hijack blocked: instance dies, new instance denies foreign claim", async () => {
    const dbPath = makeTempDbPath();
    const keyA: ApiKeySpec = { key: "key-A", scope: "own" };
    const keyB: ApiKeySpec = { key: "key-B", scope: "own" };

    // First process lifetime — key A claims sess-restart.
    const storeV1 = new SessionStore(dbPath);
    const baseV1 = await bootInstance({ apiKeys: [keyA, keyB], store: storeV1 });
    const r1 = await fetch(`${baseV1}/v1/task`, {
      method: "POST",
      headers: { "x-api-key": keyA.key, "content-type": "application/json" },
      body: JSON.stringify({ session_id: "sess-restart", text: "go" }),
    });
    expect(r1.status).toBe(202);

    // Shut down and spin a fresh server on the same file.
    await handles.splice(0).reduce(
      (p, h) => p.then(() => h.stop()),
      Promise.resolve(),
    );
    storeV1.close();

    const storeV2 = new SessionStore(dbPath);
    const baseV2 = await bootInstance({ apiKeys: [keyA, keyB], store: storeV2 });

    // Key B attempts the hijack. Before this slice, the new in-memory
    // map would have been empty and B would have succeeded. Now it's
    // blocked at the SQLite-backed ownership check.
    const r2 = await fetch(`${baseV2}/v1/task`, {
      method: "POST",
      headers: { "x-api-key": keyB.key, "content-type": "application/json" },
      body: JSON.stringify({ session_id: "sess-restart", text: "hijack" }),
    });
    expect(r2.status).toBe(403);
    const body = await r2.json();
    expect(body.reason).toBe("session_scope");

    storeV2.close();
  });
});
