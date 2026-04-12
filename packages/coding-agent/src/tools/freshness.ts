import { promises as fs } from "node:fs";
import { createHash } from "node:crypto";
import type { FreshnessEntry } from "../state.js";

/**
 * S03 — freshness helpers.
 *
 * Pure-ish utilities (I/O via `fs.promises`) used by `read_file` (capture),
 * `write_file` (capture), and `edit_file` (verify). Keyed by
 * `${agent_id}:${absolutePath}` so parent + subagent runtimes track their
 * own fresh views of the same file.
 */

export type { FreshnessEntry } from "../state.js";

/** Build the per-(agent, path) channel key. */
export function freshnessKey(agentId: string, absPath: string): string {
  return `${agentId}:${absPath}`;
}

/**
 * Read `absPath`, hash its full bytes (sha256 hex), and return a
 * `FreshnessEntry`. When the file exceeds `maxBytes`, the entry is marked
 * `over_cap: true` with `sha256: ""` — mtime is still captured so the
 * strict-mode guard can fall back to mtime-only drift detection.
 */
export async function captureFreshness(
  absPath: string,
  agentId: string,
  maxBytes: number,
): Promise<{ entry: FreshnessEntry; bytes: Buffer | null }> {
  const st = await fs.stat(absPath);
  const at = Date.now();
  if (st.size > maxBytes) {
    const entry: FreshnessEntry = {
      mtime: st.mtimeMs,
      sha256: "",
      at,
      agent_id: agentId,
      over_cap: true,
    };
    return { entry, bytes: null };
  }
  const bytes = await fs.readFile(absPath);
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const entry: FreshnessEntry = {
    mtime: st.mtimeMs,
    sha256,
    at,
    agent_id: agentId,
  };
  return { entry, bytes };
}

/**
 * Compare a stored `FreshnessEntry` against the current on-disk state of
 * `absPath`. Returns `{ok: true, kind:"fresh"}` when the record matches or
 * a discriminated failure describing which check failed.
 *
 * Over-cap entries skip the sha check — the caller has already acknowledged
 * that large files are mtime-only (NFR-1).
 */
export async function verifyFreshness(
  entry: FreshnessEntry | undefined,
  absPath: string,
  maxBytes: number,
): Promise<
  | { ok: true; kind: "fresh" }
  | { ok: false; kind: "no_read" | "mtime_drift" | "hash_drift" | "ttl_expired"; ageMs?: number }
> {
  if (!entry) return { ok: false, kind: "no_read" };
  let st;
  try {
    st = await fs.stat(absPath);
  } catch {
    // File gone or unreadable — treat as drift.
    return { ok: false, kind: "mtime_drift" };
  }
  if (st.mtimeMs !== entry.mtime) {
    return { ok: false, kind: "mtime_drift" };
  }
  if (entry.over_cap) return { ok: true, kind: "fresh" };
  // Size mismatch is a hash-drift (different bytes) without needing to hash.
  if (st.size > maxBytes) {
    // Current file is over-cap but the stored entry wasn't — treat as drift.
    return { ok: false, kind: "hash_drift" };
  }
  const bytes = await fs.readFile(absPath);
  const sha = createHash("sha256").update(bytes).digest("hex");
  if (sha !== entry.sha256) return { ok: false, kind: "hash_drift" };
  return { ok: true, kind: "fresh" };
}

/**
 * Compute sha256 hex of raw bytes. Exposed so `edit_file` / `write_file`
 * post-write verification can compare "bytes I just wrote" against a re-read
 * of the file with identical hashing.
 */
export function sha256Hex(buf: Buffer): string {
  return createHash("sha256").update(buf).digest("hex");
}
