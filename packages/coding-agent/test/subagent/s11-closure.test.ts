import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentRuntime, type CompiledGraphLike } from "../../src/runtime.js";
import { SessionStore } from "../../src/session-store.js";
import { defaultSettings } from "../../src/defaults.js";

/**
 * S12-minimal T7m — verifies `_cancelSubagentTasksOnAbort` routes through
 * the real `SessionStore.walkAgentLineage` CTE instead of the S11
 * same-thread approximation.
 *
 * Scenario: two tasks exist on the parent thread, both `in_progress`:
 *   - task A assigned to "sub-agent-1" (registered as parent's descendant
 *     via a thread_create SessionEntry → CTE returns it).
 *   - task B assigned to "unrelated-agent" (NEVER registered anywhere).
 *
 * Parent abort() should cancel A (lineage hit) but leave B alone (not in
 * lineage) — which is materially different from the old approximation
 * that cancelled every task whose assignee differed from self.
 */

const NOOP: CompiledGraphLike = { async *stream() { return; } };

describe("S11 lineage walk closure (S12-minimal T7m)", () => {
  let dir: string;
  let store: SessionStore;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "oni-s12m-s11closure-"));
    store = new SessionStore(join(dir, "s.db"));
  });

  afterEach(async () => {
    store.close();
    await rm(dir, { recursive: true, force: true });
  });

  it("abort() cancels tasks for lineage descendants only — unrelated agents untouched", async () => {
    const thread = store.create({ cwd: dir, model: "mock" });
    // Register "sub-agent-1" as a child of "parent-agent".
    store.appendEntry({
      thread_id: thread.id,
      parent_id: store.getLeaf(thread.id),
      kind: "thread_create",
      payload: {
        thread_id: `${thread.id}-sub`,
        parent_thread_id: thread.id,
        agent_id: "sub-agent-1",
        parent_agent_id: "parent-agent",
        agent_role: "subagent",
        created_at: Date.now(),
      },
    });

    const emitted: Array<{ type: string; [k: string]: unknown }> = [];
    const runtime = new AgentRuntime({
      compiled: NOOP,
      threadId: thread.id,
      emit: (e) => emitted.push(e),
      settings: defaultSettings(),
      skills: [],
      sessionStore: store,
      agentIdProvider: () => "parent-agent",
      agentRole: "root",
    });
    try {
      const a = await runtime.taskCreate(
        { title: "lineage-task", assignee_agent_id: "sub-agent-1" },
        "parent-agent",
      );
      await runtime.taskUpdate(
        { task_id: a.task.task_id, status: "in_progress" },
        "sub-agent-1",
      );
      const b = await runtime.taskCreate(
        { title: "unrelated-task", assignee_agent_id: "unrelated-agent" },
        "parent-agent",
      );
      await runtime.taskUpdate(
        { task_id: b.task.task_id, status: "in_progress" },
        "unrelated-agent",
      );
      runtime.abort();
      // Wait for fire-and-forget cancellations.
      await new Promise((r) => setTimeout(r, 50));
      expect(runtime.taskGet(a.task.task_id)!.status).toBe("cancelled");
      expect(runtime.taskGet(b.task.task_id)!.status).toBe("in_progress");
    } finally {
      await runtime.destroy();
    }
  });

  it("_cancelSubagentTasksOnAbort calls walkAgentLineage on the SessionStore (spy)", async () => {
    const thread = store.create({ cwd: dir, model: "mock" });
    const walkSpy = vi.spyOn(store, "walkAgentLineage");
    const runtime = new AgentRuntime({
      compiled: NOOP,
      threadId: thread.id,
      emit: () => {},
      settings: defaultSettings(),
      skills: [],
      sessionStore: store,
      agentIdProvider: () => "parent-agent",
      agentRole: "root",
    });
    try {
      // Create an in_progress task so the walk is meaningful.
      const t = await runtime.taskCreate(
        { title: "busy", assignee_agent_id: "some-agent" },
        "parent-agent",
      );
      await runtime.taskUpdate(
        { task_id: t.task.task_id, status: "in_progress" },
        "some-agent",
      );
      runtime.abort();
      await new Promise((r) => setTimeout(r, 50));
      expect(walkSpy).toHaveBeenCalled();
      // First call arg must be the parent's agent_id.
      expect(walkSpy.mock.calls[0]?.[0]).toBe("parent-agent");
    } finally {
      await runtime.destroy();
      walkSpy.mockRestore();
    }
  });
});
