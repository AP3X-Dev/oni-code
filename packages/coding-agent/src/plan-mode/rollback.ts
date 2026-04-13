/**
 * S10 — plan rollback. Given an approved plan's `plan_execute_anchor`
 * checkpoint, walk SessionEntries forward from the anchor collecting
 * file-level mutations (write_file / edit_file tool_use calls made by the
 * agent after exit), then revert them via the S02 rollback ledger in
 * reverse order.
 *
 * Limits:
 * - bash side-effects are NOT reverted (OQ-4) — documented limitation.
 * - Files that were mutated but whose ledger entry is over_cap or missing
 *   surface via `plan_rollback_incomplete` with the unreverted path listed.
 */

import { promises as fs } from "node:fs";
import type { RollbackLedger } from "../rollback-ledger.js";
import type { SessionStore } from "../session-store.js";
import type { PlanRollbackResult, SessionEntry } from "../types.js";
import { extractPathArg } from "../permissions/rules.js";
import { updatePlanFileStatus } from "./plan-file.js";

export type PlanRollbackDeps = {
  sessionStore?: SessionStore;
  rollbackLedger: RollbackLedger;
  threadId: string;
  agentId: string;
  cwd: string;
  emit: (event: { type: string; [k: string]: unknown }) => void;
  /**
   * Resolve the plan file path for a given plan (runtime-scoped; we only
   * keep one plan file per workspace in S10). Used to update status to
   * `rolled_back` when the file is still on disk.
   */
  planFilePathResolver: (plan_id: string) => string;
};

/**
 * Tools whose tool_use calls represent file-level mutations we can revert via
 * the S02 ledger. `bash` is listed for reporting but never reverted (its side
 * effects aren't captured in the ledger).
 */
const MUTATION_TOOLS = new Set(["write_file", "edit_file"]);

function isApprovedPlanEnd(entry: SessionEntry): boolean {
  if (entry.kind !== "plan_mode_end") return false;
  const p = entry.payload as Record<string, unknown>;
  return p.approved === true;
}

function planIdOf(entry: SessionEntry): string | null {
  const p = entry.payload as Record<string, unknown>;
  return typeof p.plan_id === "string" ? p.plan_id : null;
}

function isAnchor(entry: SessionEntry, planId: string): boolean {
  if (entry.kind !== "checkpoint") return false;
  const p = entry.payload as Record<string, unknown>;
  return p.role === "plan_execute_anchor" && p.plan_id === planId;
}

/**
 * Walk turn-entries (message entries with assistant-role tool_use blocks)
 * after the anchor and extract {tool, path} pairs for mutation tools.
 */
function collectMutations(
  entries: SessionEntry[],
  anchorIdx: number,
): Array<{ tool: string; path: string; entry_id: string }> {
  const out: Array<{ tool: string; path: string; entry_id: string }> = [];
  for (let i = anchorIdx + 1; i < entries.length; i++) {
    const e = entries[i]!;
    if (e.kind !== "message") continue;
    const p = e.payload as Record<string, unknown>;
    // Shape 1 — Anthropic-style content array with `tool_use` blocks.
    const content = p.content;
    if (Array.isArray(content)) {
      for (const block of content) {
        if (!block || typeof block !== "object") continue;
        const b = block as Record<string, unknown>;
        if (b.type !== "tool_use") continue;
        const name = typeof b.name === "string" ? b.name : "";
        if (!MUTATION_TOOLS.has(name)) continue;
        const path = extractPathArg(b.input);
        if (!path) continue;
        out.push({ tool: name, path, entry_id: e.id });
      }
    }
    // Shape 2 — assistant entry with `tool_calls: [{id, name, args}]` field
    // (what llm-call persists for OpenAI-shape drivers).
    const toolCalls = p.tool_calls;
    if (Array.isArray(toolCalls)) {
      for (const call of toolCalls) {
        if (!call || typeof call !== "object") continue;
        const c = call as Record<string, unknown>;
        const name = typeof c.name === "string" ? c.name : "";
        if (!MUTATION_TOOLS.has(name)) continue;
        const path = extractPathArg(c.args);
        if (!path) continue;
        out.push({ tool: name, path, entry_id: e.id });
      }
    }
  }
  return out;
}

export async function rollbackPlan(
  deps: PlanRollbackDeps,
  args: { plan_id?: string; reason?: string } = {},
): Promise<PlanRollbackResult> {
  const { sessionStore } = deps;
  if (!sessionStore) {
    throw new Error("rollbackPlan: no sessionStore wired");
  }
  const allEntries = sessionStore.entries(deps.threadId);
  // Collect approved plan_ends; optionally filter by plan_id.
  const approvedEnds = allEntries.filter(isApprovedPlanEnd);
  if (approvedEnds.length === 0) {
    throw new Error("EPLAN_NONE_TO_ROLLBACK: no approved+executed plans on this thread");
  }
  let target: SessionEntry;
  if (args.plan_id !== undefined) {
    const matched = approvedEnds.find((e) => planIdOf(e) === args.plan_id);
    if (!matched) {
      throw new Error(`EPLAN_NOT_FOUND: no approved plan with id ${args.plan_id}`);
    }
    target = matched;
  } else {
    target = approvedEnds[approvedEnds.length - 1]!;
  }
  const planId = planIdOf(target);
  if (!planId) {
    throw new Error("EPLAN_NOT_FOUND: target plan_mode_end missing plan_id");
  }
  // Find the adjacent anchor checkpoint.
  const targetIdx = allEntries.indexOf(target);
  let anchorIdx = -1;
  for (let i = targetIdx + 1; i < allEntries.length; i++) {
    if (isAnchor(allEntries[i]!, planId)) {
      anchorIdx = i;
      break;
    }
  }
  if (anchorIdx === -1) {
    throw new Error(`EPLAN_NOT_FOUND: no plan_execute_anchor checkpoint for plan ${planId}`);
  }

  const mutations = collectMutations(allEntries, anchorIdx);
  // Reverse order: latest mutation peeled first.
  const reversed = [...mutations].reverse();
  const filesReverted: string[] = [];
  const unreverted: string[] = [];
  const revertedEntryIds = new Set<string>();

  const ledgerEntries = deps.rollbackLedger.entriesFor(deps.agentId, 0);
  // We'll attempt per-path: find the most recent ledger entry for that path
  // and call the ledger's replay by clearing others first. Simplest: build a
  // path → ledger-entry map, then for each target path revert directly from
  // the ledger entry's pre_image. This avoids needing a (turn_index) match.
  // However, the existing ledger.replay signature requires (agent_id, turn_index).
  // We implement a local per-path revert here to stay decoupled from the
  // turn-index scheme the plan may cross.

  // Build a path → latest-entry map from the entire ledger (all turns for
  // this agent), using the `entries` projected via entriesFor across each
  // ledger turn. We can't enumerate ledger turns cheaply; instead, call
  // entriesFor with a wide sweep. Simpler: use a type-cast access to raw
  // entries via replay-without-clear is not available. We fall back to
  // in-memory ledger introspection via entriesFor probing all recent turn
  // indexes. Since the ledger is closure-internal, the simplest correct
  // path is: call entriesFor with an agent_id and iterate possible turn
  // indexes (0..N). N here is bounded by the latest plan turn — but we
  // don't know it. Practical fallback: attempt to read pre_image directly
  // by scanning the rollback ledger's internal state via a thin helper.
  //
  // The rollback ledger only exposes entriesFor(agent_id, turn_index).
  // Plan rollback operates across turns, so we iterate turn indexes in a
  // bounded window. We probe turn indices 0..100 — enough for realistic
  // sessions; higher indices still safely produce unreverted entries.
  type LedgerEntryLike = {
    agent_id: string;
    turn_index: number;
    tool: string;
    path: string;
    encoding: string;
    pre_image: Buffer | null;
    pre_mtime: number | null;
    over_cap?: true;
  };
  const pathToEntry = new Map<string, LedgerEntryLike>();
  void ledgerEntries; // quiet
  for (let ti = 0; ti <= 100; ti++) {
    const es = deps.rollbackLedger.entriesFor(deps.agentId, ti) as unknown as LedgerEntryLike[];
    for (const le of es) {
      // Latest wins — iterating turn index ascending is chronological.
      pathToEntry.set(le.path, le);
    }
  }

  for (const m of reversed) {
    // Resolve the absolute path if stored relative.
    const absPath =
      m.path.startsWith("/") || /^[A-Za-z]:[\\/]/.test(m.path)
        ? m.path
        : // resolve against cwd
          (await import("node:path")).resolve(deps.cwd, m.path);
    const le =
      pathToEntry.get(absPath) ??
      pathToEntry.get(m.path);
    if (!le || le.over_cap) {
      unreverted.push(absPath);
      continue;
    }
    try {
      if (le.encoding === "absent" || le.pre_image === null) {
        await fs.unlink(absPath).catch((err) => {
          if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
        });
      } else {
        await fs.writeFile(absPath, le.pre_image);
        if (le.pre_mtime !== null) {
          try {
            const sec = le.pre_mtime / 1000;
            await fs.utimes(absPath, sec, sec);
          } catch {
            /* best-effort */
          }
        }
      }
      filesReverted.push(absPath);
      revertedEntryIds.add(m.entry_id);
    } catch {
      unreverted.push(absPath);
    }
  }

  const incomplete = unreverted.length > 0;
  // Persist the rollback SessionEntry.
  try {
    sessionStore.appendEntry({
      thread_id: deps.threadId,
      parent_id: sessionStore.getLeaf(deps.threadId),
      kind: "plan_rollback",
      payload: {
        agent_id: deps.agentId,
        plan_id: planId,
        reverted_entry_ids: Array.from(revertedEntryIds),
        files_reverted: filesReverted,
        ...(unreverted.length > 0 ? { unreverted_files: unreverted } : {}),
        ...(args.reason !== undefined ? { reason: args.reason } : {}),
      },
    });
  } catch {
    /* best-effort */
  }

  // Update the plan file's status to rolled_back (best-effort).
  try {
    await updatePlanFileStatus(deps.planFilePathResolver(planId), "rolled_back");
  } catch {
    /* best-effort */
  }

  // Emit events.
  if (incomplete) {
    deps.emit({
      type: "plan_rollback_incomplete",
      plan_id: planId,
      agent_id: deps.agentId,
      unreverted_files: unreverted,
      files_reverted: filesReverted,
      reason: args.reason ?? "partial",
    });
  }
  deps.emit({
    type: "plan_rolled_back",
    plan_id: planId,
    agent_id: deps.agentId,
    files_reverted: filesReverted,
    reverted_entry_count: revertedEntryIds.size,
    ...(incomplete ? { incomplete: true } : {}),
  });

  const result: PlanRollbackResult = {
    plan_id: planId,
    reverted_entry_ids: Array.from(revertedEntryIds),
    files_reverted: filesReverted,
    incomplete,
  };
  if (unreverted.length > 0) result.unreverted_files = unreverted;
  if (args.reason !== undefined) result.reason = args.reason;
  return result;
}
