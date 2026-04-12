import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtemp, rm, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DriverEvent, DriverRequest, LLMStreamDriver } from "../../src/llm-driver.js";
import { createAgentSession } from "../../src/sdk.js";

/**
 * Integration test for Item #1: settings and skills must flow from the caller
 * through to the live turn state so that system-prompt-builder sees them.
 *
 * The SDK's previous implementation merged `options.settings` and then
 * discarded the result (`void settings;`), and never loaded skills from disk.
 * A capturing driver records the DriverRequest that llm-call emits so we can
 * assert the final `system` string.
 */

class CapturingDriver implements LLMStreamDriver {
  captured: DriverRequest | null = null;
  constructor(private readonly script: DriverEvent[]) {}
  async *stream(req: DriverRequest): AsyncIterable<DriverEvent> {
    this.captured = req;
    for (const ev of this.script) yield ev;
  }
}

async function drain(iter: AsyncIterable<unknown>): Promise<void> {
  for await (const _ of iter) {
    void _;
  }
}

async function tempRoots(): Promise<{ cwd: string; configRoot: string; clean: () => Promise<void> }> {
  const root = await mkdtemp(join(tmpdir(), "oni-session-ctx-"));
  const cwd = join(root, "project");
  const configRoot = join(root, "configRoot");
  await mkdir(cwd, { recursive: true });
  await mkdir(configRoot, { recursive: true });
  return { cwd, configRoot, clean: () => rm(root, { recursive: true, force: true }) };
}

describe("createAgentSession — session context wiring (Item #1)", () => {
  let t: Awaited<ReturnType<typeof tempRoots>>;
  beforeEach(async () => {
    t = await tempRoots();
  });
  afterEach(async () => {
    await t.clean();
  });

  it("loads project skills and includes them in the driver request's system prompt", async () => {
    const skillsDir = join(t.cwd, ".oni", "skills");
    await mkdir(skillsDir, { recursive: true });
    await writeFile(
      join(skillsDir, "rewrite-bug.md"),
      "---\nname: rewrite-bug\ndescription: Rewrite a buggy function using TDD\n---\n\nBody goes here.\n",
      "utf8",
    );

    const driver = new CapturingDriver([
      { type: "text_delta", text: "ok" },
      { type: "stop", reason: "end_turn" },
    ]);

    const session = await createAgentSession({
      cwd: t.cwd,
      config_root: t.configRoot,
      driver,
    });
    try {
      await drain(session.prompt("hello"));
    } finally {
      await session.dispose();
    }

    expect(driver.captured, "driver should have been invoked").not.toBeNull();
    const system = driver.captured!.system;
    expect(system).toContain("rewrite-bug");
    expect(system).toContain("Rewrite a buggy function using TDD");
  });

  it("honors the caller's skills option when provided directly (no disk load)", async () => {
    // Also prove the inject-into-state path works when caller supplies skills
    // programmatically — the SDK should pass them through to graph state on
    // every turn, not fall back to the empty default.
    const driver = new CapturingDriver([
      { type: "text_delta", text: "ok" },
      { type: "stop", reason: "end_turn" },
    ]);

    const session = await createAgentSession({
      cwd: t.cwd,
      config_root: t.configRoot,
      driver,
      skills: [
        {
          name: "caller-provided",
          description: "Skill passed directly into createAgentSession",
          path: "/virtual/caller-provided.md",
          source: "project",
          disableModelInvocation: false,
          body: "body",
        },
      ],
    });
    try {
      await drain(session.prompt("hello"));
    } finally {
      await session.dispose();
    }

    expect(driver.captured).not.toBeNull();
    expect(driver.captured!.system).toContain("caller-provided");
    expect(driver.captured!.system).toContain("Skill passed directly into createAgentSession");
  });
});
