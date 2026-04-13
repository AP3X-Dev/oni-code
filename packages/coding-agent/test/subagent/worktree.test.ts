import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve as pathResolve } from "node:path";
import { spawnSync } from "node:child_process";
import {
  createWorktree,
  detectWorktreeConflict,
  removeWorktree,
  resolveWorktreePath,
  WorktreeError,
} from "../../src/subagent/worktree.js";

/**
 * S12b T1b — live `git worktree` tests. Creates a throwaway git repo under
 * tmpdir, exercises the worktree module against the real binary. When git
 * is unavailable on this host, the suite is skipped.
 */

function hasGit(): boolean {
  try {
    const r = spawnSync("git", ["--version"], { encoding: "utf8" });
    return r.status === 0;
  } catch {
    return false;
  }
}

const hasGitBinary = hasGit();

// eslint-disable-next-line @typescript-eslint/no-unused-expressions
(hasGitBinary ? describe : describe.skip)("S12b worktree module (T1b)", () => {
  let repoDir: string;

  beforeAll(async () => {
    repoDir = await mkdtemp(join(tmpdir(), "oni-s12b-wt-"));
    // Initialize a real git repo + a commit so HEAD is valid for worktree add.
    const run = (cmd: string, args: string[]) =>
      spawnSync(cmd, args, { cwd: repoDir, encoding: "utf8" });
    const init = run("git", ["init", "--initial-branch=main", "."]);
    if (init.status !== 0) {
      // Fallback for older git that doesn't support --initial-branch.
      run("git", ["init", "."]);
      run("git", ["checkout", "-b", "main"]);
    }
    run("git", ["config", "user.email", "s12b@test.local"]);
    run("git", ["config", "user.name", "s12b"]);
    run("git", ["config", "commit.gpgsign", "false"]);
    writeFileSync(join(repoDir, "README.md"), "seed\n");
    run("git", ["add", "."]);
    run("git", ["commit", "-m", "seed"]);
  });

  afterAll(async () => {
    if (repoDir) await rm(repoDir, { recursive: true, force: true });
  });

  it("resolveWorktreePath joins under parent cwd and rejects path traversal", () => {
    const parent = repoDir;
    const p = resolveWorktreePath(parent, ".oni/worktrees/wt-a", ".oni/worktrees");
    expect(p.startsWith(pathResolve(parent))).toBe(true);
    expect(() => resolveWorktreePath(parent, "../outside", ".oni/worktrees")).toThrow(
      /EWORKTREE_CONFLICT/,
    );
    // Absolute path that escapes cwd is rejected.
    const abs = pathResolve(parent, "..", "siblings-outside");
    expect(() => resolveWorktreePath(parent, abs, ".oni/worktrees")).toThrow(
      /EWORKTREE_CONFLICT/,
    );
  });

  it("createWorktree adds a detached worktree; detectWorktreeConflict sees collision", async () => {
    const wtPath = join(repoDir, ".oni/worktrees/wt-a");
    await createWorktree(repoDir, wtPath);
    expect(existsSync(wtPath)).toBe(true);
    // Second create at the same path must be flagged by the conflict helper.
    const conflict = detectWorktreeConflict(repoDir, wtPath);
    expect(conflict).toBe(true);
    // Cleanup for this case.
    await removeWorktree(repoDir, wtPath);
    expect(existsSync(wtPath)).toBe(false);
  });

  it("createWorktree throws EWORKTREE_CONFLICT when destination directory already exists", async () => {
    const wtPath = join(repoDir, ".oni/worktrees/wt-collide");
    mkdirSync(wtPath, { recursive: true });
    writeFileSync(join(wtPath, "existing.txt"), "already here\n");
    await expect(createWorktree(repoDir, wtPath)).rejects.toBeInstanceOf(
      WorktreeError,
    );
    // Leaves the pre-existing dir untouched.
    expect(existsSync(join(wtPath, "existing.txt"))).toBe(true);
  });

  it("removeWorktree is idempotent against missing paths", async () => {
    const wtPath = join(repoDir, ".oni/worktrees/nope");
    await expect(removeWorktree(repoDir, wtPath)).resolves.toBeUndefined();
  });
});
