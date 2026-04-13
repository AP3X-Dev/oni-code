import { describe, expect, it } from "vitest";
import { buildSystemPrompt } from "../../src/system-prompt.js";
import { makeSystemPromptCache } from "../../src/system-prompt-cache.js";
import { defaultSettings } from "../../src/defaults.js";

/**
 * S12-minimal T9m — subagent banner in the system prompt + agent_role as a
 * cache-key factor.
 */

describe("system prompt subagent banner (S12-minimal T9m)", () => {
  const baseInput = {
    cwd: process.cwd(),
    configRoot: process.cwd(),
    settings: defaultSettings(),
    skills: [],
    tools: [],
    flags: {},
    modelName: "mock",
    thinkingLevel: "off" as const,
  };

  it("injects 'Subagent Context' section when agentRole === 'subagent'", async () => {
    const promptSub = await buildSystemPrompt({
      ...baseInput,
      agentRole: "subagent",
      parentAgentId: "parent-xyz",
    });
    expect(promptSub).toContain("## Subagent Context");
    expect(promptSub).toContain("parent-xyz");
    const promptRoot = await buildSystemPrompt({ ...baseInput, agentRole: "root" });
    expect(promptRoot).not.toContain("## Subagent Context");
  });

  it("cache rebuilds when agent_role changes even with identical inputs", async () => {
    const cache = makeSystemPromptCache();
    const asRoot = await cache.get(
      { ...baseInput, agentRole: "root" },
      buildSystemPrompt,
    );
    // Second call with same role = hit.
    await cache.get({ ...baseInput, agentRole: "root" }, buildSystemPrompt);
    // Third call with role=subagent = miss (rebuild).
    const asSub = await cache.get(
      { ...baseInput, agentRole: "subagent", parentAgentId: "p" },
      buildSystemPrompt,
    );
    expect(cache.stats.hits).toBe(1);
    expect(cache.stats.builds).toBe(2);
    expect(asRoot).not.toEqual(asSub);
    expect(asSub).toContain("## Subagent Context");
  });
});
