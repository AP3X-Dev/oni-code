import { describe, expect, it } from "vitest";
import type { Message } from "@oni.bot/core/messages";
import {
  compact,
  extractPriorSummary,
  hasPriorSummary,
} from "../../src/compaction.js";
import type { CompactionInput } from "../../src/compaction.js";
import { defaultSettings } from "../../src/defaults.js";
import type { DriverEvent, DriverRequest, LLMStreamDriver } from "../../src/llm-driver.js";

/**
 * S08 — iterative-fold unit tests. Live-path: real `compact()` with a
 * capturing driver that records the system prompt so we can assert template
 * selection + driver routing.
 */

function msg(role: Message["role"], content: string, id?: string): Message {
  return { id: id ?? `${role}-${content.slice(0, 6)}`, role, content };
}

/** A driver that records every `stream()` request and replays a scripted text. */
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

function baseInput(overrides: Partial<CompactionInput> = {}): CompactionInput {
  const driver = new CapturingDriver(["SHORT-SUMMARY"]);
  return {
    messages: [
      msg("user", "A".repeat(400)),
      msg("assistant", "B".repeat(400)),
      msg("user", "C".repeat(400)),
    ],
    trigger: "threshold",
    settings: defaultSettings(),
    driver,
    modelName: "test-model",
    thinkingLevel: "off",
    agentRole: "root",
    escalationLevel: 0,
    keepRecentApplied: 50,
    ...overrides,
  };
}

describe("extractPriorSummary / hasPriorSummary", () => {
  it("returns null when messages[0] is absent", () => {
    expect(extractPriorSummary([])).toBeNull();
    expect(hasPriorSummary([])).toBe(false);
  });

  it("returns null when messages[0] is not a summary marker", () => {
    const msgs = [msg("user", "hello")];
    expect(extractPriorSummary(msgs)).toBeNull();
    expect(hasPriorSummary(msgs)).toBe(false);
  });

  it("extracts inner text of a <conversation_summary> block at messages[0]", () => {
    const msgs = [
      msg("user", "<conversation_summary>\nprior decisions\n</conversation_summary>"),
      msg("assistant", "ok"),
    ];
    expect(extractPriorSummary(msgs)).toBe("prior decisions");
    expect(hasPriorSummary(msgs)).toBe(true);
  });
});

describe("compact() — iterative fold", () => {
  it("uses fold template (system contains <prior>) when prior summary is supplied", async () => {
    const driver = new CapturingDriver(["MERGED"]);
    const input = baseInput({
      driver,
      priorSummary: "the original user asked for X",
    });
    const result = await compact(input);
    expect(result.summary).toBe("MERGED");
    expect(driver.calls).toHaveLength(1);
    expect(driver.calls[0]!.system).toContain("<prior>");
    expect(driver.calls[0]!.system).toContain("the original user asked for X");
  });

  it("uses root template (no <prior>) when priorSummary is null/absent", async () => {
    const driver = new CapturingDriver(["FRESH"]);
    const input = baseInput({ driver, priorSummary: null });
    const result = await compact(input);
    expect(result.summary).toBe("FRESH");
    expect(driver.calls[0]!.system).not.toContain("<prior>");
  });

  it("routes through summaryDriver when provided instead of driver", async () => {
    const primaryDriver = new CapturingDriver(["WRONG"]);
    const summaryDriver = new CapturingDriver(["RIGHT"]);
    const input = baseInput({
      driver: primaryDriver,
      summaryDriver,
      summaryModelName: "openai/gpt-4o-mini",
    });
    const result = await compact(input);
    expect(result.summary).toBe("RIGHT");
    expect(primaryDriver.calls).toHaveLength(0);
    expect(summaryDriver.calls).toHaveLength(1);
    expect(summaryDriver.calls[0]!.model).toBe("openai/gpt-4o-mini");
  });

  it("re-prompts with a stricter instruction when summary exceeds max_summary_tokens", async () => {
    // Produce an overlong summary first; stricter retry returns something small.
    // max_summary_tokens default 800 → ~3200 chars at 4 chars/token.
    const long = "x".repeat(10_000); // way over
    const driver = new CapturingDriver([long, "TIGHT"]);
    const settings = defaultSettings();
    settings.compaction.max_summary_tokens = 100; // ~400 chars cap
    const input = baseInput({ driver, settings });
    const result = await compact(input);
    // Two calls: first (overlong), second (retry with stricter system).
    expect(driver.calls.length).toBe(2);
    expect(driver.calls[1]!.system).toMatch(/strict|compress|shorter|under \d+ tokens/i);
    // Retry fit under the cap → result is the short one.
    expect(result.summary).toBe("TIGHT");
  });

  it("truncates at token boundary if stricter retry still exceeds the cap", async () => {
    const long1 = "x".repeat(10_000);
    const long2 = "y".repeat(10_000);
    const driver = new CapturingDriver([long1, long2]);
    const settings = defaultSettings();
    settings.compaction.max_summary_tokens = 50; // ~200 chars cap
    const input = baseInput({ driver, settings });
    const result = await compact(input);
    expect(driver.calls.length).toBe(2);
    // Final summary is truncated at roughly the cap (plus a short
    // "[truncated]" marker appended by the helper).
    expect(result.summary.length).toBeLessThanOrEqual(200 + 20);
    expect(result.summary).toMatch(/truncated/);
  });
});
