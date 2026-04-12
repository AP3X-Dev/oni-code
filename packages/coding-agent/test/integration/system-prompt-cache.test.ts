import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtemp, rm, mkdir, writeFile, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildSystemPrompt } from "../../src/system-prompt.js";
import { makeSystemPromptCache } from "../../src/system-prompt-cache.js";
import { defaultSettings } from "../../src/defaults.js";

/**
 * Integration test for Item #9: `buildSystemPrompt` cache with mtime-based
 * invalidation. Without this, every turn walks cwd → filesystem root
 * reading AGENTS.md / CLAUDE.md / APPEND_SYSTEM.md on every turn.
 */

async function tempRoots(): Promise<{ cwd: string; configRoot: string; clean: () => Promise<void> }> {
  const root = await mkdtemp(join(tmpdir(), "oni-sysprompt-cache-"));
  const cwd = join(root, "project");
  const configRoot = join(root, "configRoot");
  await mkdir(cwd, { recursive: true });
  await mkdir(configRoot, { recursive: true });
  return { cwd, configRoot, clean: () => rm(root, { recursive: true, force: true }) };
}

describe("SystemPromptCache (Item #9)", () => {
  let t: Awaited<ReturnType<typeof tempRoots>>;
  beforeEach(async () => { t = await tempRoots(); });
  afterEach(async () => { await t.clean(); });

  const baseInput = (cwd: string, configRoot: string): Parameters<typeof buildSystemPrompt>[0] => ({
    cwd,
    configRoot,
    settings: defaultSettings(),
    skills: [],
    tools: [],
    flags: {},
    modelName: "mock",
    thinkingLevel: "off",
    now: new Date("2026-04-12T00:00:00Z"),
  });

  it("cache hits on a second call with identical inputs (AGENTS.md unchanged)", async () => {
    await writeFile(join(t.cwd, "AGENTS.md"), "CACHED_AGENTS_CONTENT\n", "utf8");
    const cache = makeSystemPromptCache();

    const first = await cache.get(baseInput(t.cwd, t.configRoot), buildSystemPrompt);
    const second = await cache.get(baseInput(t.cwd, t.configRoot), buildSystemPrompt);

    expect(first).toBe(second);
    expect(first).toContain("CACHED_AGENTS_CONTENT");
    expect(cache.stats.builds).toBe(1);
    expect(cache.stats.hits).toBe(1);
    expect(cache.stats.misses).toBe(1);
  });

  it("cache invalidates when an input file mtime advances", async () => {
    const agents = join(t.cwd, "AGENTS.md");
    await writeFile(agents, "V1\n", "utf8");
    const cache = makeSystemPromptCache();

    const first = await cache.get(baseInput(t.cwd, t.configRoot), buildSystemPrompt);
    expect(first).toContain("V1");

    // Rewrite with new content and bump mtime explicitly (utimes works
    // without waiting for filesystem resolution drift on fast machines).
    await writeFile(agents, "V2\n", "utf8");
    const future = new Date(Date.now() + 5000);
    await utimes(agents, future, future);

    const second = await cache.get(baseInput(t.cwd, t.configRoot), buildSystemPrompt);
    expect(second).toContain("V2");
    expect(second).not.toContain("V1");
    expect(cache.stats.builds).toBe(2);
  });

  it("cache invalidates when a new input file is added", async () => {
    const cache = makeSystemPromptCache();

    const first = await cache.get(baseInput(t.cwd, t.configRoot), buildSystemPrompt);
    expect(first).not.toContain("NEW_AGENTS");

    await writeFile(join(t.cwd, "AGENTS.md"), "NEW_AGENTS_CONTENT\n", "utf8");

    const second = await cache.get(baseInput(t.cwd, t.configRoot), buildSystemPrompt);
    expect(second).toContain("NEW_AGENTS_CONTENT");
    expect(cache.stats.builds).toBe(2);
  });

  it("cache invalidates when the modelName changes (non-file input)", async () => {
    const cache = makeSystemPromptCache();

    const first = await cache.get(baseInput(t.cwd, t.configRoot), buildSystemPrompt);
    expect(first).toContain("mock");

    const second = await cache.get(
      { ...baseInput(t.cwd, t.configRoot), modelName: "other-model" },
      buildSystemPrompt,
    );
    expect(second).toContain("other-model");
    expect(cache.stats.builds).toBe(2);
  });

  it("invalidate() clears the cache", async () => {
    const cache = makeSystemPromptCache();
    await cache.get(baseInput(t.cwd, t.configRoot), buildSystemPrompt);
    expect(cache.stats.builds).toBe(1);

    cache.invalidate();

    await cache.get(baseInput(t.cwd, t.configRoot), buildSystemPrompt);
    expect(cache.stats.builds).toBe(2);
  });
});
