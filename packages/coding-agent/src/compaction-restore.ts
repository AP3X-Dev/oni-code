/**
 * S08 — post-compaction file restoration.
 *
 * On successful root-agent compaction, the node walks `state.file_freshness`
 * and restores head-slice snippets of the top-K most-recently-touched files
 * as synthetic tool-result messages inserted after the summary. This keeps
 * the model anchored on the files it was actively working on when the
 * pre-cut portion of the conversation lost the original `read_file`
 * outputs.
 *
 * DEVIATION FROM SPEC:
 *   The spec describes ranking by `last_read_turn` / `last_edit_turn` and
 *   classifying each restoration as `reason: "read" | "edit"`. Those
 *   fields do not exist on `FreshnessEntry` in the current codebase —
 *   freshness is recorded by both `read_file` and `write_file` tools via
 *   `captureFreshness`, which only stores (mtime, sha256, at, agent_id,
 *   over_cap). For S08 we use `entry.at` (capture timestamp) as the
 *   recency proxy and default `reason: "read"` for every entry. Future
 *   work can extend `FreshnessEntry` with turn-index fields if the
 *   heuristic proves insufficient.
 *
 * The rest of the behavior matches spec:
 *   - Top-K selection.
 *   - Per-file snippet capped at `perFileMaxBytes` (head slice only).
 *   - Total bytes capped at `bytesBudget`; lowest-ranked whole entries
 *     drop if the budget is exceeded.
 *   - Missing / unreadable files are reported via the `skipped` array
 *     (and the caller emits `compaction_file_restore_skipped`).
 */

import type { Message } from "@oni.bot/core/messages";
import type { FreshnessEntry } from "./state.js";
import type { RestoredFileEntry } from "./compaction.js";

export interface RestoreOpts {
  topK: number;
  perFileMaxBytes: number;
  bytesBudget: number;
}

export type RestoreSkip = {
  path: string;
  reason: "missing" | "unreadable" | "over_budget";
};

/**
 * Extract the absolute path from a freshness-channel key.
 *
 * Keys are formatted as `${agent_id}:${absolutePath}` per
 * `freshnessKey()` in `src/tools/freshness.ts`. We split on the first
 * colon so Windows drive letters (e.g. `agent:C:/x.ts`) survive.
 */
function pathFromKey(key: string): string {
  const colon = key.indexOf(":");
  if (colon < 0) return key;
  return key.slice(colon + 1);
}

function escapeXml(value: string): string {
  return value.replace(/[&<>"']/g, (ch) => {
    switch (ch) {
      case "&":
        return "&amp;";
      case "<":
        return "&lt;";
      case ">":
        return "&gt;";
      case "\"":
        return "&quot;";
      case "'":
        return "&apos;";
      default:
        return ch;
    }
  });
}

/**
 * Rank freshness entries by `at` descending, then select the top-K that
 * fit within the provided budgets.
 *
 * `cutIndex` is accepted for forward-compat with a future turn-index-based
 * filter but unused in S08 — all eligible freshness entries are considered.
 */
export function selectRestoreFiles(
  freshness: Record<string, FreshnessEntry>,
  cutIndex: number,
  opts: RestoreOpts,
): FreshnessEntry[] {
  void cutIndex;
  const entries = Object.entries(freshness);
  if (entries.length === 0) return [];
  // Rank by capture timestamp desc; ties broken by path lex (deterministic).
  entries.sort(([ka, a], [kb, b]) => {
    if (b.at !== a.at) return b.at - a.at;
    return ka.localeCompare(kb);
  });
  // Select by topK ordering only. Byte-budget enforcement is done at
  // build time where we have actual on-disk sizes; selecting based on
  // worst-case per-file caps would under-pick when files are small
  // relative to the cap (which is the norm for real source files).
  const picked: FreshnessEntry[] = [];
  for (const [key, e] of entries) {
    if (picked.length >= opts.topK) break;
    // Attach the resolved path on the returned shape so callers don't have
    // to re-parse the key. We use a shallow clone + a `__path` field for
    // internal use; buildRestoredMessages reads it via `pathFromKey` on the
    // original key space, so we stash the key instead via a parallel path.
    // Simpler: just carry the entry; the caller re-derives path from agent_id
    // + the `path` injected on `FreshnessEntry` below.
    (e as FreshnessEntry & { __key?: string }).__key = key;
    picked.push(e);
  }
  return picked;
}

/**
 * Read each selected freshness entry's file (via the injected `readFile`),
 * build a synthetic tool-result message per successful read, and return
 * the parallel message + entry lists plus a `skipped` list for the caller
 * to emit `compaction_file_restore_skipped` events.
 *
 * Message shape (chosen to match Claude Code's tool-result framing):
 *   {
 *     id: "restore-msg-<n>",
 *     role: "tool",
 *     content: [{ type: "tool_result", tool_use_id: "restore-<n>", content: "<restored_file ...>" }]
 *   }
 *
 * The `tool_use_id` pattern `restore-<n>` is deliberately distinct from
 * real tool-use ids so downstream filters can drop restorations during
 * loop-detection hashing / freshness-capture passes.
 */
export async function buildRestoredMessages(
  files: readonly FreshnessEntry[],
  opts: RestoreOpts,
  readFile: (path: string) => Promise<Buffer | null>,
): Promise<{
  messages: Message[];
  entries: RestoredFileEntry[];
  skipped: RestoreSkip[];
}> {
  const messages: Message[] = [];
  const entries: RestoredFileEntry[] = [];
  const skipped: RestoreSkip[] = [];
  let idx = 0;
  let bytesUsed = 0;
  for (const f of files) {
    const key = (f as FreshnessEntry & { __key?: string }).__key ?? "";
    const path = pathFromKey(key);
    let buf: Buffer | null;
    try {
      buf = await readFile(path);
    } catch {
      skipped.push({ path, reason: "unreadable" });
      continue;
    }
    if (!buf) {
      skipped.push({ path, reason: "missing" });
      continue;
    }
    // Budget enforcement: if we've already filled the budget, skip trailing
    // entries (lowest-ranked drop first since input is rank-ordered).
    if (bytesUsed >= opts.bytesBudget) {
      skipped.push({ path, reason: "over_budget" });
      continue;
    }
    // Per-file cap, further clipped by remaining budget so the last pick
    // doesn't push cumulative usage past the total.
    const remaining = opts.bytesBudget - bytesUsed;
    const cap = Math.min(buf.length, opts.perFileMaxBytes, remaining);
    const head = buf.subarray(0, cap).toString("utf8");
    const toolCallId = `restore-${idx}`;
    const escapedPath = escapeXml(path);
    const escapedHead = escapeXml(head);
    const content =
      `<restored_file path="${escapedPath}" tool_call_id="${toolCallId}">\n` +
      `<snippet bytes="${head.length}">${escapedHead}</snippet>\n` +
      `</restored_file>`;
    messages.push({
      id: `restore-msg-${Date.now()}-${idx}`,
      role: "tool",
      content,
      tool_call_id: toolCallId,
      metadata: { restored: true },
    });
    entries.push({
      path,
      bytes: head.length,
      tool_call_id: toolCallId,
      reason: "read",
    });
    bytesUsed += head.length;
    idx += 1;
  }
  return { messages, entries, skipped };
}
