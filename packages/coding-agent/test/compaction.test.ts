import { describe, expect, it } from "vitest";
import type { Message } from "@oni.bot/core/messages";
import { compact, estimateTokens, findCutPoint, shouldCompact } from "../src/compaction.js";
import { defaultSettings } from "../src/defaults.js";
import { MockDriver } from "../src/llm-driver.js";
import { makeBranchSummaryProvider } from "../src/branch-summary.js";
import type { SessionEntry } from "../src/types.js";

function msg(role: Message["role"], content: string, id?: string): Message {
  return { id: id ?? `${role}-${content.slice(0, 6)}`, role, content };
}

describe("estimateTokens", () => {
  it("uses chars/4 + 3 overhead per message", () => {
    const m1 = msg("user", "1234"); // 4 chars ~ 1 token + 3 overhead = 4
    const m2 = msg("assistant", "12345678"); // 8 chars ~ 2 tokens + 3 overhead = 5
    const total = estimateTokens([m1, m2]);
    expect(total).toBe(4 + 5);
  });

  it("handles empty list", () => {
    expect(estimateTokens([])).toBe(0);
  });

  it("handles structured content arrays by JSON-stringifying", () => {
    const m: Message = {
      id: "x",
      role: "assistant",
      content: JSON.stringify([{ type: "text", text: "hi" }]),
    };
    expect(estimateTokens([m])).toBeGreaterThan(0);
  });
});

describe("shouldCompact", () => {
  it("fires when context is within reserve window", () => {
    expect(shouldCompact({ contextTokens: 9600, contextWindow: 10000, reserveTokens: 500 })).toBe(true);
  });
  it("does not fire when well below reserve", () => {
    expect(shouldCompact({ contextTokens: 100, contextWindow: 10000, reserveTokens: 500 })).toBe(false);
  });
});

describe("findCutPoint", () => {
  it("returns 0 when the entire list fits under the budget", () => {
    const messages = [msg("user", "short")];
    expect(findCutPoint(messages, 10_000)).toBe(0);
  });

  it("returns the oldest trailing slice that meets the budget", () => {
    const messages = [
      msg("user", "A".repeat(400)),
      msg("assistant", "B".repeat(400)),
      msg("user", "C".repeat(400)),
      msg("assistant", "D".repeat(400)),
    ];
    // Each msg ~ 100 tokens + 3 overhead = 103
    // Keeping 200 tokens of recent means we need >=2 messages from the tail.
    const cut = findCutPoint(messages, 200);
    // The cut point (oldest index kept) should leave at least ~200 tokens of tail.
    expect(cut).toBeLessThanOrEqual(2);
    expect(cut).toBeGreaterThanOrEqual(1);
  });
});

describe("compact — LLM-driven summary path", () => {
  it("builds a summary message + kept tail", async () => {
    const settings = defaultSettings();
    settings.compaction.keep_recent_tokens = 100; // small budget so we actually cut

    const messages = [
      msg("user", "A".repeat(500), "a"),
      msg("assistant", "B".repeat(500), "b"),
      msg("user", "recent-1", "r1"),
      msg("assistant", "recent-2", "r2"),
    ];
    const driver = new MockDriver([
      [
        { type: "text_delta", text: "summary text goes here" },
        { type: "stop", reason: "end_turn" },
      ],
    ]);
    const result = await compact({
      messages,
      trigger: "threshold",
      settings,
      driver,
      modelName: "mock",
      thinkingLevel: "off",
    });
    expect(result.summary).toBe("summary text goes here");
    expect(result.messages[0]?.role).toBe("user");
    expect(String(result.messages[0]?.content)).toContain("summary text goes here");
    // Recent tail preserved.
    expect(result.messages.some((m) => m.id === "r1")).toBe(true);
    expect(result.messages.some((m) => m.id === "r2")).toBe(true);
  });

  it("honors customInstructions in the summary system prompt", async () => {
    const settings = defaultSettings();
    settings.compaction.keep_recent_tokens = 1;
    let capturedSystem = "";
    const driver = new (class {
      async *stream(req: { system: string }): AsyncGenerator<{ type: "text_delta"; text: string } | { type: "stop"; reason: "end_turn" }> {
        capturedSystem = req.system;
        yield { type: "text_delta", text: "S" };
        yield { type: "stop", reason: "end_turn" };
      }
    })();
    await compact({
      messages: [msg("user", "hello"), msg("assistant", "world")],
      trigger: "manual",
      settings,
      driver: driver as unknown as MockDriver,
      modelName: "mock",
      thinkingLevel: "off",
      customInstructions: "focus on files touched",
    });
    expect(capturedSystem).toContain("focus on files touched");
  });

  it("fromHook=true skips the LLM and uses customInstructions verbatim", async () => {
    const settings = defaultSettings();
    const driver = new MockDriver([[{ type: "text_delta", text: "should not appear" }, { type: "stop", reason: "end_turn" }]]);
    const result = await compact({
      messages: [msg("user", "a".repeat(500)), msg("user", "b".repeat(500))],
      trigger: "manual",
      settings,
      driver,
      modelName: "mock",
      thinkingLevel: "off",
      customInstructions: "EXTENSION-SUPPLIED SUMMARY",
      fromHook: true,
    });
    expect(result.summary).toBe("EXTENSION-SUPPLIED SUMMARY");
    expect(result.fromHook).toBe(true);
  });
});

describe("makeBranchSummaryProvider", () => {
  it("streams a summary from the driver over the transcript of entries", async () => {
    const driver = new MockDriver([
      [
        { type: "text_delta", text: "branch summary" },
        { type: "stop", reason: "end_turn" },
      ],
    ]);
    const provider = makeBranchSummaryProvider({ driver, modelName: "mock", thinkingLevel: "off" });
    const entries: SessionEntry[] = [
      {
        id: "e1",
        thread_id: "t",
        parent_id: null,
        kind: "message",
        payload: { role: "user", content: "hi" },
        created_at: 0,
      },
    ];
    const out = await provider(entries);
    expect(out).toBe("branch summary");
  });

  it("returns a placeholder when driver emits nothing", async () => {
    const driver = new MockDriver([[{ type: "stop", reason: "end_turn" }]]);
    const provider = makeBranchSummaryProvider({ driver, modelName: "mock", thinkingLevel: "off" });
    const out = await provider([]);
    expect(out).toBe("(empty branch summary)");
  });
});
