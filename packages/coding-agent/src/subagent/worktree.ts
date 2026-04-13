/**
 * S12b — `git worktree` lifecycle for subagent execution_mode: "worktree".
 *
 * Thin wrappers over the `git` binary so the runtime never shells out
 * directly. All failures raise `WorktreeError` with a stable `code`:
 *
 *   - EWORKTREE_CONFLICT — path already exists on disk, resolves outside the
 *     parent cwd, or `git worktree list` already references it.
 *   - EWORKTREE_GIT      — git subprocess failed (unclean HEAD, bad repo, etc.).
 *
 * Everything is synchronous under the hood (spawnSync) because `git worktree`
 * is a fast-running operation and serializing it against the runtime's
 * turn-in-flight guard is simpler than juggling async subprocess lifecycles.
 */

import { existsSync, readdirSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { resolve as pathResolve, sep as pathSep } from "node:path";

export class WorktreeError extends Error {
  constructor(
    public readonly code: "EWORKTREE_CONFLICT" | "EWORKTREE_GIT",
    message: string,
    public readonly detail?: string,
  ) {
    super(message);
    this.name = "WorktreeError";
  }
}

/**
 * Resolve a caller-supplied worktree path relative to the parent cwd.
 * Rejects anything that resolves outside the parent (path traversal or
 * absolute escape). `base` is consulted purely for error messages; the
 * actual join is unconditional so callers can pass either an already-
 * relative "base/name" path or just "name".
 */
export function resolveWorktreePath(
  parentCwd: string,
  requested: string,
  _base: string,
): string {
  if (!requested || requested.length === 0) {
    throw new WorktreeError(
      "EWORKTREE_CONFLICT",
      "EWORKTREE_CONFLICT: worktree_path must be a non-empty relative path",
    );
  }
  const parentAbs = pathResolve(parentCwd);
  const abs = pathResolve(parentAbs, requested);
  // Reject traversal: resolved must be inside (or equal to) parentAbs.
  if (!(abs === parentAbs || abs.startsWith(parentAbs + pathSep))) {
    throw new WorktreeError(
      "EWORKTREE_CONFLICT",
      `EWORKTREE_CONFLICT: worktree_path resolves outside parent cwd (${abs})`,
    );
  }
  // Equal-to-parent is also a conflict (would clobber the caller's repo).
  if (abs === parentAbs) {
    throw new WorktreeError(
      "EWORKTREE_CONFLICT",
      "EWORKTREE_CONFLICT: worktree_path cannot equal the parent cwd",
    );
  }
  return abs;
}

/**
 * True when a target path is already either on-disk (and non-empty) OR
 * registered with `git worktree list`. Pre-flight check used by the runtime
 * so we can emit `EWORKTREE_CONFLICT` without any SessionEntries.
 */
export function detectWorktreeConflict(
  parentCwd: string,
  absPath: string,
): boolean {
  try {
    if (existsSync(absPath)) {
      // Treat a non-empty directory as a conflict. An empty dir is fine —
      // `git worktree add` handles it cleanly.
      try {
        const entries = readdirSync(absPath);
        if (entries.length > 0) return true;
      } catch {
        // If we can't read it, be conservative and treat as conflict.
        return true;
      }
    }
  } catch {
    /* fall through to git-list check */
  }
  // Parse `git worktree list --porcelain`.
  try {
    const res = spawnSync("git", ["worktree", "list", "--porcelain"], {
      cwd: parentCwd,
      encoding: "utf8",
    });
    if (res.status !== 0) return false;
    const target = pathResolve(absPath).toLowerCase();
    for (const line of (res.stdout ?? "").split(/\r?\n/)) {
      if (!line.startsWith("worktree ")) continue;
      const p = line.slice("worktree ".length).trim();
      if (pathResolve(p).toLowerCase() === target) return true;
    }
  } catch {
    /* missing git → no conflict via list */
  }
  return false;
}

/**
 * Add a detached worktree at `absPath` anchored on HEAD. Throws
 * `WorktreeError("EWORKTREE_CONFLICT", ...)` when the destination already
 * has content, and `EWORKTREE_GIT` when the subprocess fails for any
 * other reason (unclean HEAD, missing ref, etc.).
 */
export async function createWorktree(
  parentCwd: string,
  absPath: string,
): Promise<void> {
  if (detectWorktreeConflict(parentCwd, absPath)) {
    throw new WorktreeError(
      "EWORKTREE_CONFLICT",
      `EWORKTREE_CONFLICT: destination ${absPath} already exists or is a registered worktree`,
    );
  }
  const res = spawnSync(
    "git",
    ["worktree", "add", "--detach", absPath, "HEAD"],
    { cwd: parentCwd, encoding: "utf8" },
  );
  if (res.status !== 0) {
    // Git sometimes reports "is not a working tree" when HEAD is bad.
    const stderr = (res.stderr ?? "").toString().trim();
    // Distinguish conflict-class (path already exists / already used) from
    // genuine git failures.
    if (/already exists|already checked out|already used by worktree/i.test(stderr)) {
      throw new WorktreeError(
        "EWORKTREE_CONFLICT",
        `EWORKTREE_CONFLICT: git reports ${absPath} is already in use`,
        stderr,
      );
    }
    throw new WorktreeError(
      "EWORKTREE_GIT",
      `EWORKTREE_GIT: git worktree add failed: ${stderr || "unknown error"}`,
      stderr,
    );
  }
}

/**
 * Remove a worktree registered at `absPath`. Uses `--force` so uncommitted
 * subagent work is removed along with the directory. Idempotent against
 * missing paths — returns cleanly if the target is already gone.
 */
export async function removeWorktree(
  parentCwd: string,
  absPath: string,
): Promise<void> {
  if (!existsSync(absPath)) {
    // Also drop a stale registration when git still tracks it.
    spawnSync("git", ["worktree", "prune"], {
      cwd: parentCwd,
      encoding: "utf8",
    });
    return;
  }
  const res = spawnSync(
    "git",
    ["worktree", "remove", "--force", absPath],
    { cwd: parentCwd, encoding: "utf8" },
  );
  if (res.status !== 0) {
    const stderr = (res.stderr ?? "").toString().trim();
    throw new WorktreeError(
      "EWORKTREE_GIT",
      `EWORKTREE_GIT: git worktree remove failed: ${stderr || "unknown error"}`,
      stderr,
    );
  }
}
