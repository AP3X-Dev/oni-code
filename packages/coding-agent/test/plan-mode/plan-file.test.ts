import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtemp, rm, readFile, writeFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import matter from "gray-matter";
import {
  writePlanFile,
  readPlanFile,
  updatePlanFileStatus,
  defaultPlanBody,
} from "../../src/plan-mode/plan-file.js";

describe("S10 — plan-file I/O", () => {
  let root: string;
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "oni-s10-planfile-"));
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("writePlanFile creates the plan file (creating parent dir) and writes frontmatter + default body", async () => {
    const planPath = join(root, ".oni", "plan.md");
    await writePlanFile(planPath, {
      plan_id: "p-1",
      agent_id: "a-1",
      thread_id: "t-1",
      cwd: root,
      created_at: "2026-04-12T00:00:00.000Z",
      status: "drafting",
    });
    const txt = await readFile(planPath, "utf8");
    const parsed = matter(txt);
    expect(parsed.data.plan_id).toBe("p-1");
    expect(parsed.data.agent_id).toBe("a-1");
    expect(parsed.data.status).toBe("drafting");
    expect(parsed.content).toContain("# Plan");
    expect(parsed.content).toContain("## Steps");
    expect(parsed.content).toContain("## Files to modify");
    expect(parsed.content).toContain("## Success criteria");
    // No orphan .tmp alongside the final file.
    await expect(stat(planPath + ".tmp")).rejects.toThrow();
  });

  it("readPlanFile parses frontmatter and returns null on missing file", async () => {
    const planPath = join(root, ".oni", "plan.md");
    expect(await readPlanFile(planPath)).toBeNull();
    await writePlanFile(planPath, {
      plan_id: "p-2",
      agent_id: "a-2",
      thread_id: "t-2",
      cwd: root,
      created_at: "2026-04-12T00:00:00.000Z",
      status: "drafting",
    });
    const out = await readPlanFile(planPath);
    expect(out).not.toBeNull();
    expect(out!.metadata.plan_id).toBe("p-2");
    expect(out!.metadata.status).toBe("drafting");
    expect(out!.body).toContain("# Plan");
  });

  it("updatePlanFileStatus rewrites frontmatter.status without dropping body", async () => {
    const planPath = join(root, ".oni", "plan.md");
    await writePlanFile(planPath, {
      plan_id: "p-3",
      agent_id: "a-3",
      thread_id: "t-3",
      cwd: root,
      created_at: "2026-04-12T00:00:00.000Z",
      status: "drafting",
    });
    // Simulate model editing the body.
    const before = await readFile(planPath, "utf8");
    const withCustomBody = before.replace(
      defaultPlanBody(),
      "# Plan\n\nCustom body content.\n",
    );
    await writeFile(planPath, withCustomBody);

    await updatePlanFileStatus(planPath, "approved");
    const after = await readPlanFile(planPath);
    expect(after).not.toBeNull();
    expect(after!.metadata.status).toBe("approved");
    expect(after!.body).toContain("Custom body content");
  });

  it("defaultPlanBody template contains required sections", () => {
    const body = defaultPlanBody();
    expect(body).toContain("# Plan");
    expect(body).toContain("## Steps");
    expect(body).toContain("## Files to modify");
    expect(body).toContain("## Success criteria");
  });
});
