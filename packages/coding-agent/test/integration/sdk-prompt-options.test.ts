import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtemp, rm, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DriverEvent, DriverRequest, LLMStreamDriver } from "../../src/llm-driver.js";
import { createAgentSession } from "../../src/sdk.js";

/**
 * Integration test for Item #10: the SDK's `PromptOptions.images` and
 * `PromptOptions.streaming_behavior` fields are declared in the public type
 * but NOT yet implemented in `prompt()`. To avoid silent API drift, the SDK
 * writes a one-time warning to stderr (or a caller-supplied sink) when
 * these fields are passed, so consumers notice the gap.
 */

class FastDriver implements LLMStreamDriver {
  async *stream(_req: DriverRequest): AsyncIterable<DriverEvent> {
    yield { type: "text_delta", text: "ok" };
    yield { type: "stop", reason: "end_turn" };
  }
}

async function drain(iter: AsyncIterable<unknown>): Promise<void> {
  for await (const _ of iter) {
    void _;
  }
}

async function tempRoots(): Promise<{ cwd: string; configRoot: string; clean: () => Promise<void> }> {
  const root = await mkdtemp(join(tmpdir(), "oni-prompt-options-"));
  const cwd = join(root, "project");
  const configRoot = join(root, "configRoot");
  await mkdir(cwd, { recursive: true });
  await mkdir(configRoot, { recursive: true });
  return { cwd, configRoot, clean: () => rm(root, { recursive: true, force: true }) };
}

describe("SDK PromptOptions triage (Item #10)", () => {
  let t: Awaited<ReturnType<typeof tempRoots>>;
  beforeEach(async () => { t = await tempRoots(); });
  afterEach(async () => { await t.clean(); });

  it("warns once when `images` is passed (currently not implemented)", async () => {
    const warnings: string[] = [];
    const session = await createAgentSession({
      cwd: t.cwd,
      config_root: t.configRoot,
      driver: new FastDriver(),
      onWarning: (msg) => warnings.push(msg),
    });
    try {
      await drain(session.prompt("hi", { images: [{ path: "/fake.png" }] }));
      await drain(session.prompt("again", { images: [{ path: "/fake.png" }] }));
    } finally {
      await session.dispose();
    }

    // Once — later calls are silent to avoid log spam.
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/images/);
    expect(warnings[0]).toMatch(/not implemented/);
  });

  it("warns once when `streaming_behavior` is passed", async () => {
    const warnings: string[] = [];
    const session = await createAgentSession({
      cwd: t.cwd,
      config_root: t.configRoot,
      driver: new FastDriver(),
      onWarning: (msg) => warnings.push(msg),
    });
    try {
      await drain(session.prompt("hi", { streaming_behavior: "steer" }));
    } finally {
      await session.dispose();
    }

    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/streaming_behavior/);
    expect(warnings[0]).toMatch(/not implemented/);
  });

  it("is silent when PromptOptions is omitted (no regression on the common path)", async () => {
    const warnings: string[] = [];
    const session = await createAgentSession({
      cwd: t.cwd,
      config_root: t.configRoot,
      driver: new FastDriver(),
      onWarning: (msg) => warnings.push(msg),
    });
    try {
      await drain(session.prompt("hi"));
      await drain(session.prompt("again"));
    } finally {
      await session.dispose();
    }

    expect(warnings).toEqual([]);
  });
});
