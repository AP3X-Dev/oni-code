import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionStore } from "../../src/session-store.js";

/**
 * S12a T2s — SessionStore lineage helpers:
 *   - listChildThreads(parent_thread_id): string[]
 *   - walkAgentLineage(agent_id): string[]
 *
 * Both powered by `thread_create` entries whose payload carries
 * `{ thread_id, parent_thread_id, agent_id, parent_agent_id, agent_role }`.
 */

async function tempStore(): Promise<{
  store: SessionStore;
  clean: () => Promise<void>;
}> {
  const dir = await mkdtemp(join(tmpdir(), "oni-s12-lineage-"));
  const store = new SessionStore(join(dir, "s.db"));
  return {
    store,
    clean: async () => {
      store.close();
      await rm(dir, { recursive: true, force: true });
    },
  };
}

/**
 * Register a thread as a subagent of another by appending a `thread_create`
 * SessionEntry on the parent thread. Returns the new thread_id.
 */
function registerSubThread(
  store: SessionStore,
  parentThreadId: string,
  parentAgentId: string,
  childAgentId: string,
  role: "subagent" | "coordinator" = "subagent",
): string {
  const session = store.create({ cwd: ".", model: "mock" });
  store.appendEntry({
    thread_id: parentThreadId,
    parent_id: store.getLeaf(parentThreadId),
    kind: "thread_create",
    payload: {
      thread_id: session.id,
      parent_thread_id: parentThreadId,
      agent_id: childAgentId,
      parent_agent_id: parentAgentId,
      agent_role: role,
      created_at: Date.now(),
    },
  });
  return session.id;
}

describe("SessionStore lineage (S12a T2s)", () => {
  let ctx: Awaited<ReturnType<typeof tempStore>>;

  beforeEach(async () => {
    ctx = await tempStore();
  });

  afterEach(async () => {
    await ctx.clean();
  });

  it("listChildThreads returns [] when no children", () => {
    const { store } = ctx;
    const root = store.create({ cwd: ".", model: "mock" });
    expect(store.listChildThreads(root.id)).toEqual([]);
  });

  it("listChildThreads returns direct child thread ids", () => {
    const { store } = ctx;
    const root = store.create({ cwd: ".", model: "mock" });
    const child1 = registerSubThread(store, root.id, "root-agent", "sub-1");
    const child2 = registerSubThread(store, root.id, "root-agent", "sub-2");

    const kids = store.listChildThreads(root.id);
    expect(new Set(kids)).toEqual(new Set([child1, child2]));
  });

  it("walkAgentLineage returns DFS chain parent → sub → sub-sub", () => {
    const { store } = ctx;
    const root = store.create({ cwd: ".", model: "mock" });
    const subThread = registerSubThread(store, root.id, "root-agent", "sub-agent");
    registerSubThread(store, subThread, "sub-agent", "subsub-agent");

    const lineage = store.walkAgentLineage("root-agent");
    expect(lineage[0]).toBe("root-agent");
    expect(new Set(lineage)).toEqual(
      new Set(["root-agent", "sub-agent", "subsub-agent"]),
    );
    // Depth ordering: root before sub-agent before subsub-agent.
    expect(lineage.indexOf("sub-agent")).toBeLessThan(
      lineage.indexOf("subsub-agent"),
    );
  });

  it("walkAgentLineage caps at depth 10", () => {
    const { store } = ctx;
    const root = store.create({ cwd: ".", model: "mock" });
    // Build 15-deep chain.
    let parentThread = root.id;
    let parentAgent = "root-agent";
    for (let i = 0; i < 15; i++) {
      const childAgent = `agent-${i}`;
      parentThread = registerSubThread(store, parentThread, parentAgent, childAgent);
      parentAgent = childAgent;
    }
    const lineage = store.walkAgentLineage("root-agent");
    // 1 (root) + 10 (capped). The CTE `depth < 10` admits depths 0..9 inclusive
    // for the CHILD step, so we get root + 10 descendants = 11 total.
    expect(lineage.length).toBeLessThanOrEqual(11);
    expect(lineage[0]).toBe("root-agent");
  });

  it("walkAgentLineage with unknown agent returns [agent_id] only", () => {
    const { store } = ctx;
    const lineage = store.walkAgentLineage("nonexistent");
    expect(lineage).toEqual(["nonexistent"]);
  });
});
