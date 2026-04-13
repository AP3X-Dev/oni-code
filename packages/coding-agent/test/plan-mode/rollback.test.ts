import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtemp, rm, mkdir, writeFile, readFile, stat, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionStore } from "../../src/session-store.js";
import { createRollbackLedger } from "../../src/rollback-ledger.js";
import { rollbackPlan } from "../../src/plan-mode/rollback.js";
import { writePlanFile, readPlanFile } from "../../src/plan-mode/plan-file.js";

async function tempRoots(): Promise<{ cwd: string; configRoot: string; clean: () => Promise<void> }> {
  const root = await mkdtemp(join(tmpdir(), "oni-s10-roll-"));
  const cwd = join(root, "project");
  const configRoot = join(root, "configRoot");
  await mkdir(cwd, { recursive: true });
  await mkdir(configRoot, { recursive: true });
  return { cwd, configRoot, clean: () => rm(root, { recursive: true, force: true }) };
}

type Setup = {
  cwd: string;
  store: SessionStore;
  threadId: string;
  agentId: string;
  cleanup: () => Promise<void>;
};

async function setup(t: Awaited<ReturnType<typeof tempRoots>>): Promise<Setup> {
  const store = new SessionStore(join(t.configRoot, "sessions.db"));
  const threadId = store.create({ cwd: t.cwd, model: "mock" }).id;
  return {
    cwd: t.cwd,
    store,
    threadId,
    agentId: "agent-1",
    cleanup: async () => {
      store.close();
    },
  };
}

describe("S10 — rollbackPlan", () => {
  let t: Awaited<ReturnType<typeof tempRoots>>;
  beforeEach(async () => {
    t = await tempRoots();
  });
  afterEach(async () => {
    await t.clean();
  });

  it("EPLAN_NONE_TO_ROLLBACK when no approved plans exist", async () => {
    const s = await setup(t);
    try {
      const emitted: Array<{ type: string; [k: string]: unknown }> = [];
      const ledger = createRollbackLedger({});
      await expect(
        rollbackPlan(
          {
            sessionStore: s.store,
            rollbackLedger: ledger,
            threadId: s.threadId,
            agentId: s.agentId,
            cwd: s.cwd,
            emit: (e) => emitted.push(e as { type: string; [k: string]: unknown }),
            planFilePathResolver: () => join(s.cwd, ".oni", "plan.md"),
          },
          {},
        ),
      ).rejects.toThrow(/EPLAN_NONE_TO_ROLLBACK/);
    } finally {
      await s.cleanup();
    }
  });

  it("EPLAN_NOT_FOUND when plan_id is unknown", async () => {
    const s = await setup(t);
    try {
      s.store.appendEntry({
        thread_id: s.threadId,
        parent_id: null,
        kind: "plan_mode_end",
        payload: { plan_id: "known-1", approved: true, agent_id: s.agentId, new_mode: "auto" },
      });
      s.store.appendEntry({
        thread_id: s.threadId,
        parent_id: null,
        kind: "checkpoint",
        payload: { role: "plan_execute_anchor", plan_id: "known-1", agent_id: s.agentId },
      });
      const ledger = createRollbackLedger({});
      await expect(
        rollbackPlan(
          {
            sessionStore: s.store,
            rollbackLedger: ledger,
            threadId: s.threadId,
            agentId: s.agentId,
            cwd: s.cwd,
            emit: () => {},
            planFilePathResolver: () => join(s.cwd, ".oni", "plan.md"),
          },
          { plan_id: "unknown-id" },
        ),
      ).rejects.toThrow(/EPLAN_NOT_FOUND/);
    } finally {
      await s.cleanup();
    }
  });

  it("reverts mutations, appends plan_rollback entry, emits plan_rolled_back, updates plan file status", async () => {
    const s = await setup(t);
    try {
      // Seed plan lifecycle: plan_mode_start → plan_mode_end (approved) → anchor checkpoint → message with tool_use → message with tool_result.
      const planId = "p-ok";
      const planFilePath = join(s.cwd, ".oni", "plan.md");
      await writePlanFile(planFilePath, {
        plan_id: planId,
        agent_id: s.agentId,
        thread_id: s.threadId,
        cwd: s.cwd,
        created_at: new Date().toISOString(),
        status: "approved",
      });
      s.store.appendEntry({
        thread_id: s.threadId,
        parent_id: null,
        kind: "plan_mode_start",
        payload: { plan_id: planId, agent_id: s.agentId, previous_mode: "auto" },
      });
      s.store.appendEntry({
        thread_id: s.threadId,
        parent_id: null,
        kind: "plan_mode_end",
        payload: { plan_id: planId, agent_id: s.agentId, approved: true, new_mode: "auto" },
      });
      s.store.appendEntry({
        thread_id: s.threadId,
        parent_id: null,
        kind: "checkpoint",
        payload: { role: "plan_execute_anchor", plan_id: planId, agent_id: s.agentId },
      });
      const targetPath = join(s.cwd, "created.txt");
      // Pre-image: file did not exist before. After "write", we put it on disk.
      await writeFile(targetPath, "new content");
      const ledger = createRollbackLedger({});
      ledger.append({
        agent_id: s.agentId,
        turn_index: 1,
        tool: "write_file",
        path: targetPath,
        encoding: "absent",
        pre_image: null,
        pre_mtime: null,
      });
      // Persist a synthetic assistant tool_use message pointing at that write.
      s.store.appendEntry({
        thread_id: s.threadId,
        parent_id: null,
        kind: "message",
        payload: {
          role: "assistant",
          content: [
            {
              type: "tool_use",
              id: "tu-1",
              name: "write_file",
              input: { path: targetPath, content: "new content" },
            },
          ],
        },
      });

      const emitted: Array<{ type: string; [k: string]: unknown }> = [];
      const result = await rollbackPlan(
        {
          sessionStore: s.store,
          rollbackLedger: ledger,
          threadId: s.threadId,
          agentId: s.agentId,
          cwd: s.cwd,
          emit: (e) => emitted.push(e as { type: string; [k: string]: unknown }),
          planFilePathResolver: () => planFilePath,
        },
        { plan_id: planId },
      );

      expect(result.incomplete).toBe(false);
      expect(result.files_reverted).toContain(targetPath);
      // File should be gone (pre-image was absent).
      await expect(stat(targetPath)).rejects.toThrow();
      // plan_rollback SessionEntry.
      const entries = s.store.entries(s.threadId);
      const rollback = entries.find((e) => e.kind === "plan_rollback");
      expect(rollback).toBeDefined();
      expect((rollback!.payload as Record<string, unknown>).plan_id).toBe(planId);
      // plan_rolled_back event.
      expect(emitted.some((e) => e.type === "plan_rolled_back")).toBe(true);
      // Plan file status updated.
      const parsed = await readPlanFile(planFilePath);
      expect(parsed!.metadata.status).toBe("rolled_back");
    } finally {
      await s.cleanup();
    }
  });

  it("partial rollback: manually-deleted file surfaces plan_rollback_incomplete with unreverted list", async () => {
    const s = await setup(t);
    try {
      const planId = "p-partial";
      const planFilePath = join(s.cwd, ".oni", "plan.md");
      await writePlanFile(planFilePath, {
        plan_id: planId,
        agent_id: s.agentId,
        thread_id: s.threadId,
        cwd: s.cwd,
        created_at: new Date().toISOString(),
        status: "approved",
      });
      s.store.appendEntry({
        thread_id: s.threadId,
        parent_id: null,
        kind: "plan_mode_end",
        payload: { plan_id: planId, agent_id: s.agentId, approved: true, new_mode: "auto" },
      });
      s.store.appendEntry({
        thread_id: s.threadId,
        parent_id: null,
        kind: "checkpoint",
        payload: { role: "plan_execute_anchor", plan_id: planId, agent_id: s.agentId },
      });
      // Mutation: edit_file on an EXISTING file. Pre-image had content "old".
      const existing = join(s.cwd, "existing.txt");
      await writeFile(existing, "old");
      const preImage = Buffer.from("old");
      await writeFile(existing, "new");
      const ledger = createRollbackLedger({});
      ledger.append({
        agent_id: s.agentId,
        turn_index: 1,
        tool: "edit_file",
        path: existing,
        encoding: "utf8",
        pre_image: preImage,
        pre_mtime: Date.now(),
      });
      s.store.appendEntry({
        thread_id: s.threadId,
        parent_id: null,
        kind: "message",
        payload: {
          role: "assistant",
          content: [
            { type: "tool_use", id: "tu-2", name: "edit_file", input: { path: existing } },
          ],
        },
      });
      // Seed another mutation whose ledger entry we will NOT register → unreverted.
      const ghost = join(s.cwd, "ghost.txt");
      s.store.appendEntry({
        thread_id: s.threadId,
        parent_id: null,
        kind: "message",
        payload: {
          role: "assistant",
          content: [
            { type: "tool_use", id: "tu-3", name: "write_file", input: { path: ghost } },
          ],
        },
      });

      const emitted: Array<{ type: string; [k: string]: unknown }> = [];
      const result = await rollbackPlan(
        {
          sessionStore: s.store,
          rollbackLedger: ledger,
          threadId: s.threadId,
          agentId: s.agentId,
          cwd: s.cwd,
          emit: (e) => emitted.push(e as { type: string; [k: string]: unknown }),
          planFilePathResolver: () => planFilePath,
        },
        { plan_id: planId },
      );
      expect(result.incomplete).toBe(true);
      expect(result.unreverted_files).toContain(ghost);
      expect(await readFile(existing, "utf8")).toBe("old");
      expect(emitted.some((e) => e.type === "plan_rollback_incomplete")).toBe(true);
      void unlink;
    } finally {
      await s.cleanup();
    }
  });

  it("updates plan file status to rolled_back even when partial", async () => {
    const s = await setup(t);
    try {
      const planId = "p-status";
      const planFilePath = join(s.cwd, ".oni", "plan.md");
      await writePlanFile(planFilePath, {
        plan_id: planId,
        agent_id: s.agentId,
        thread_id: s.threadId,
        cwd: s.cwd,
        created_at: new Date().toISOString(),
        status: "approved",
      });
      s.store.appendEntry({
        thread_id: s.threadId,
        parent_id: null,
        kind: "plan_mode_end",
        payload: { plan_id: planId, agent_id: s.agentId, approved: true, new_mode: "auto" },
      });
      s.store.appendEntry({
        thread_id: s.threadId,
        parent_id: null,
        kind: "checkpoint",
        payload: { role: "plan_execute_anchor", plan_id: planId, agent_id: s.agentId },
      });
      const ledger = createRollbackLedger({});
      await rollbackPlan(
        {
          sessionStore: s.store,
          rollbackLedger: ledger,
          threadId: s.threadId,
          agentId: s.agentId,
          cwd: s.cwd,
          emit: () => {},
          planFilePathResolver: () => planFilePath,
        },
        { plan_id: planId },
      );
      const parsed = await readPlanFile(planFilePath);
      expect(parsed!.metadata.status).toBe("rolled_back");
    } finally {
      await s.cleanup();
    }
  });
});
