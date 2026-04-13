import { describe, expect, it } from "vitest";
import type { Message } from "@oni.bot/core/messages";
import { compact } from "../../src/compaction.js";
import type { CompactionInput } from "../../src/compaction.js";
import { defaultSettings } from "../../src/defaults.js";
import type { DriverEvent, DriverRequest, LLMStreamDriver } from "../../src/llm-driver.js";

/**
 * S08 — subagent brief unit tests. Verifies role-based template selection
 * and brief channel population at the `compact()` layer.
 */

function msg(role: Message["role"], content: string, id?: string): Message {
  return { id: id ?? `${role}-${content.slice(0, 6)}`, role, content };
}

class CapturingDriver implements LLMStreamDriver {
  public readonly calls: DriverRequest[] = [];
  constructor(private readonly scripts: readonly string[]) {}
  async *stream(req: DriverRequest): AsyncIterable<DriverEvent> {
    this.calls.push(req);
    const i = Math.min(this.calls.length - 1, this.scripts.length - 1);
    yield { type: "text_delta", text: this.scripts[i] ?? "" };
    yield { type: "stop", reason: "end_turn" };
  }
}

const SHORT_BRIEF = `- task: find all usages of foo
- completed: scanned repo, compiled list
- findings: 12 matches in src/, 3 in tests
- blockers: none`;

function baseInput(overrides: Partial<CompactionInput> = {}): CompactionInput {
  return {
    messages: [
      msg("user", "A".repeat(400)),
      msg("assistant", "B".repeat(400)),
      msg("user", "C".repeat(400)),
    ],
    trigger: "threshold",
    settings: defaultSettings(),
    driver: new CapturingDriver([SHORT_BRIEF]),
    modelName: "test-model",
    thinkingLevel: "off",
    agentRole: "root",
    escalationLevel: 0,
    keepRecentApplied: 50,
    ...overrides,
  };
}

describe("compact() — subagent brief path", () => {
  it("uses the subagent brief template (structured prose prompt)", async () => {
    const driver = new CapturingDriver([SHORT_BRIEF]);
    const input = baseInput({ agentRole: "subagent", driver });
    await compact(input);
    expect(driver.calls).toHaveLength(1);
    const system = driver.calls[0]!.system;
    expect(system).toMatch(/subagent/i);
    expect(system).toContain("- task:");
    expect(system).toContain("- completed:");
    expect(system).toContain("- findings:");
    expect(system).toContain("- blockers:");
  });

  it("populates CompactionResult.brief for subagent role", async () => {
    const driver = new CapturingDriver([SHORT_BRIEF]);
    const input = baseInput({ agentRole: "subagent", driver });
    const result = await compact(input);
    expect(result.brief).toBe(SHORT_BRIEF);
    expect(result.agentRole).toBe("subagent");
  });

  it("leaves CompactionResult.brief null for root role", async () => {
    const driver = new CapturingDriver(["ordinary prose summary"]);
    const input = baseInput({ agentRole: "root", driver });
    const result = await compact(input);
    expect(result.brief).toBeNull();
  });

  it("retries with stricter prompt when brief exceeds subagent_brief_max_tokens", async () => {
    const long = "- task: " + "x".repeat(5_000); // way over
    const driver = new CapturingDriver([long, SHORT_BRIEF]);
    const settings = defaultSettings();
    settings.compaction.subagent_brief_max_tokens = 100;
    const input = baseInput({ agentRole: "subagent", driver, settings });
    const result = await compact(input);
    expect(driver.calls.length).toBe(2);
    expect(result.brief).toBe(SHORT_BRIEF);
  });
});
