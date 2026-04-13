import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtemp, rm, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createTasksFromPlanSteps,
  parsePlanSteps,
  type PlanBridgeRuntime,
} from "../../src/tasks/plan-bridge.js";
import { writePlanFile } from "../../src/plan-mode/plan-file.js";
import type { TaskRecord } from "../../src/types.js";

describe("S11 plan-bridge parsePlanSteps", () => {
  it("extracts numbered list under ## Steps", () => {
    const body = [
      "# Plan",
      "",
      "Some prelude text.",
      "",
      "## Steps",
      "",
      "1. Fetch inputs",
      "2. Run transform",
      "3. Emit outputs",
      "",
      "## Files to modify",
      "- src/foo.ts",
    ].join("\n");
    expect(parsePlanSteps(body)).toEqual([
      "Fetch inputs",
      "Run transform",
      "Emit outputs",
    ]);
  });

  it("returns empty when ## Steps section absent", () => {
    const body = [
      "# Plan",
      "",
      "## Goals",
      "",
      "1. Unrelated",
    ].join("\n");
    expect(parsePlanSteps(body)).toEqual([]);
  });

  it("empty list section returns empty array", () => {
    const body = "## Steps\n\n\n";
    expect(parsePlanSteps(body)).toEqual([]);
  });

  it("malformed list (non-numbered) returns empty array", () => {
    const body = [
      "## Steps",
      "",
      "- not numbered",
      "* also not",
    ].join("\n");
    expect(parsePlanSteps(body)).toEqual([]);
  });
});

describe("S11 createTasksFromPlanSteps", () => {
  let dir: string;
  let planPath: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "oni-s11-plan-bridge-"));
    await mkdir(join(dir, ".oni"), { recursive: true });
    planPath = join(dir, ".oni", "plan.md");
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("creates one task per step from the plan file", async () => {
    await writePlanFile(
      planPath,
      {
        plan_id: "plan-1",
        agent_id: "agent-a",
        thread_id: "thread-1",
        cwd: dir,
        created_at: "2026-04-12T00:00:00.000Z",
        status: "approved",
      },
      [
        "# Plan",
        "",
        "## Steps",
        "",
        "1. Alpha",
        "2. Beta",
        "3. Gamma",
      ].join("\n"),
    );
    const calls: Array<{ title: string; assignee: string }> = [];
    const runtime: PlanBridgeRuntime = {
      async taskCreate(args, _caller) {
        calls.push({
          title: args.title,
          assignee: args.assignee_agent_id ?? "",
        });
        const task: TaskRecord = {
          task_id: `tid-${calls.length}`,
          title: args.title,
          status: "pending",
          priority: "normal",
          creator_agent_id: "agent-a",
          assignee_agent_id: args.assignee_agent_id ?? "agent-a",
          depends_on: [],
          metadata: {},
          created_at: "2026-04-12T00:00:00.000Z",
          updated_at: "2026-04-12T00:00:00.000Z",
          thread_id: "thread-1",
        };
        return { task, counts: null };
      },
    };
    const result = await createTasksFromPlanSteps({
      runtime,
      planFilePath: planPath,
      callerAgentId: "agent-a",
    });
    expect(result.created).toHaveLength(3);
    expect(result.errors).toHaveLength(0);
    expect(calls.map((c) => c.title)).toEqual(["Alpha", "Beta", "Gamma"]);
    expect(calls.every((c) => c.assignee === "agent-a")).toBe(true);
  });

  it("missing plan file returns empty result with no errors", async () => {
    const runtime: PlanBridgeRuntime = {
      async taskCreate() {
        throw new Error("should not be called");
      },
    };
    const result = await createTasksFromPlanSteps({
      runtime,
      planFilePath: join(dir, "nope.md"),
      callerAgentId: "agent-a",
    });
    expect(result.created).toHaveLength(0);
    expect(result.errors).toHaveLength(0);
  });

  it("collects taskCreate errors without throwing", async () => {
    await writePlanFile(
      planPath,
      {
        plan_id: "plan-1",
        agent_id: "agent-a",
        thread_id: "thread-1",
        cwd: dir,
        created_at: "2026-04-12T00:00:00.000Z",
        status: "approved",
      },
      ["## Steps", "", "1. first", "2. second"].join("\n"),
    );
    const runtime: PlanBridgeRuntime = {
      async taskCreate(args) {
        if (args.title === "second") throw new Error("boom");
        const task: TaskRecord = {
          task_id: "tid",
          title: args.title,
          status: "pending",
          priority: "normal",
          creator_agent_id: "agent-a",
          assignee_agent_id: "agent-a",
          depends_on: [],
          metadata: {},
          created_at: "x",
          updated_at: "x",
          thread_id: "thread-1",
        };
        return { task, counts: null };
      },
    };
    const result = await createTasksFromPlanSteps({
      runtime,
      planFilePath: planPath,
      callerAgentId: "agent-a",
    });
    expect(result.created).toHaveLength(1);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]!.step).toBe("second");
  });
});
