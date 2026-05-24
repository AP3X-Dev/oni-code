import { describe, expect, it } from "vitest";
import type { Message } from "@oni.bot/core/messages";
import {
  selectRestoreFiles,
  buildRestoredMessages,
} from "../../src/compaction-restore.js";
import type { FreshnessEntry } from "../../src/state.js";

/**
 * S08 — unit tests for file restoration.
 *
 * `FreshnessEntry` does NOT currently carry `last_read_turn` /
 * `last_edit_turn` (see deviation note in `s08-summary.md`). Ranking uses
 * `entry.at` (capture timestamp) as the recency proxy — higher `at` wins.
 */

function entry(agentId: string, path: string, at: number, sha = "abc"): FreshnessEntry {
  return { mtime: at, sha256: sha, at, agent_id: agentId };
}

describe("selectRestoreFiles", () => {
  it("ranks by `at` descending and returns up to topK entries", () => {
    const freshness: Record<string, FreshnessEntry> = {
      "a:/x/a.ts": entry("a", "/x/a.ts", 100),
      "a:/x/b.ts": entry("a", "/x/b.ts", 300),
      "a:/x/c.ts": entry("a", "/x/c.ts", 200),
    };
    const picked = selectRestoreFiles(freshness, 0, {
      topK: 2,
      perFileMaxBytes: 1000,
      bytesBudget: 10_000,
    });
    expect(picked.map((p) => p.at)).toEqual([300, 200]);
  });

  it("selects by topK ordering; budget enforcement is deferred to build time", () => {
    // Selection is rank-only in S08 — actual byte enforcement happens in
    // `buildRestoredMessages` where the on-disk size is known.
    const freshness: Record<string, FreshnessEntry> = {
      "a:/x/a.ts": entry("a", "/x/a.ts", 100),
      "a:/x/b.ts": entry("a", "/x/b.ts", 300),
      "a:/x/c.ts": entry("a", "/x/c.ts", 200),
    };
    const picked = selectRestoreFiles(freshness, 0, {
      topK: 2,
      perFileMaxBytes: 100,
      bytesBudget: 150,
    });
    expect(picked.map((p) => p.at)).toEqual([300, 200]);
  });

  it("returns an empty array on empty freshness", () => {
    const picked = selectRestoreFiles({}, 0, {
      topK: 3,
      perFileMaxBytes: 100,
      bytesBudget: 1000,
    });
    expect(picked).toEqual([]);
  });
});

describe("buildRestoredMessages", () => {
  it("produces a synthetic tool-result message per selected file", async () => {
    const freshness: Record<string, FreshnessEntry> = {
      "a:/x/a.ts": entry("a", "/x/a.ts", 100),
      "a:/x/b.ts": entry("a", "/x/b.ts", 300),
    };
    const picked = selectRestoreFiles(freshness, 0, {
      topK: 2,
      perFileMaxBytes: 1000,
      bytesBudget: 10_000,
    });
    const { messages, entries } = await buildRestoredMessages(
      picked,
      { topK: 2, perFileMaxBytes: 1000, bytesBudget: 10_000 },
      async (path) => {
        if (path === "/x/b.ts") return Buffer.from("hello b");
        if (path === "/x/a.ts") return Buffer.from("hello a");
        return null;
      },
    );
    expect(entries).toHaveLength(2);
    expect(entries[0]!.path).toBe("/x/b.ts");
    expect(entries[0]!.tool_call_id).toMatch(/^restore-/);
    expect(messages).toHaveLength(2);
    const first = messages[0]!;
    expect(first.role).toBe("tool");
    const content = typeof first.content === "string" ? first.content : "";
    expect(content).toContain("<restored_file");
    expect(content).toContain("/x/b.ts");
    expect(content).toContain("hello b");
  });

  it("truncates snippets that exceed perFileMaxBytes", async () => {
    const big = Buffer.from("x".repeat(5_000));
    const freshness: Record<string, FreshnessEntry> = {
      "a:/x/big.ts": entry("a", "/x/big.ts", 100),
    };
    const picked = selectRestoreFiles(freshness, 0, {
      topK: 1,
      perFileMaxBytes: 100,
      bytesBudget: 10_000,
    });
    const { entries, messages } = await buildRestoredMessages(
      picked,
      { topK: 1, perFileMaxBytes: 100, bytesBudget: 10_000 },
      async () => big,
    );
    expect(entries[0]!.bytes).toBeLessThanOrEqual(100);
    const content = typeof messages[0]!.content === "string" ? messages[0]!.content : "";
    expect(content).toContain("<restored_file");
    // The snippet section should be close to but not exceed the cap.
    const snippetMatch = /<snippet[^>]*>([\s\S]*?)<\/snippet>/.exec(content);
    expect(snippetMatch).not.toBeNull();
    expect(snippetMatch![1]!.length).toBeLessThanOrEqual(100);
  });

  it("escapes restored file paths and snippets before wrapping them in XML-like tags", async () => {
    const freshness: Record<string, FreshnessEntry> = {
      "a:/x/a\"b.ts": entry("a", "/x/a\"b.ts", 100),
    };
    const picked = selectRestoreFiles(freshness, 0, {
      topK: 1,
      perFileMaxBytes: 1000,
      bytesBudget: 10_000,
    });
    const { messages } = await buildRestoredMessages(
      picked,
      { topK: 1, perFileMaxBytes: 1000, bytesBudget: 10_000 },
      async () => Buffer.from('before </snippet><fake>INJECT</fake> & "quote"'),
    );

    const content = String(messages[0]!.content);
    expect(content).toContain('path="/x/a&quot;b.ts"');
    expect(content).not.toContain("</snippet><fake>");
    expect(content).not.toContain("</fake>");
    expect(content).toContain(
      "before &lt;/snippet&gt;&lt;fake&gt;INJECT&lt;/fake&gt; &amp; &quot;quote&quot;",
    );
  });

  it("drops lowest-ranked with over_budget reason when cumulative bytes exceed budget", async () => {
    const freshness: Record<string, FreshnessEntry> = {
      "a:/x/a.ts": entry("a", "/x/a.ts", 100),
      "a:/x/b.ts": entry("a", "/x/b.ts", 300),
      "a:/x/c.ts": entry("a", "/x/c.ts", 200),
    };
    const picked = selectRestoreFiles(freshness, 0, {
      topK: 3,
      perFileMaxBytes: 100,
      bytesBudget: 150,
    });
    const { entries, skipped } = await buildRestoredMessages(
      picked,
      { topK: 3, perFileMaxBytes: 100, bytesBudget: 150 },
      async () => Buffer.from("y".repeat(100)),
    );
    // 1st uses 100 bytes, 2nd clipped to 50 bytes (remaining = 50),
    // 3rd dropped because bytesUsed (150) is already at budget.
    expect(entries.map((e) => e.bytes)).toEqual([100, 50]);
    expect(skipped).toHaveLength(1);
    expect(skipped[0]!.reason).toBe("over_budget");
  });

  it("emits a skip entry when readFile returns null", async () => {
    const freshness: Record<string, FreshnessEntry> = {
      "a:/x/missing.ts": entry("a", "/x/missing.ts", 100),
    };
    const picked = selectRestoreFiles(freshness, 0, {
      topK: 1,
      perFileMaxBytes: 1000,
      bytesBudget: 10_000,
    });
    const { messages, entries, skipped } = await buildRestoredMessages(
      picked,
      { topK: 1, perFileMaxBytes: 1000, bytesBudget: 10_000 },
      async () => null,
    );
    expect(entries).toEqual([]);
    expect(messages).toEqual([]);
    expect(skipped).toHaveLength(1);
    expect(skipped[0]!.path).toBe("/x/missing.ts");
    expect(skipped[0]!.reason).toMatch(/missing|unreadable|null/);
  });

  it("returns empty output for empty freshness / no picks", async () => {
    const { messages, entries, skipped } = await buildRestoredMessages(
      [],
      { topK: 3, perFileMaxBytes: 1000, bytesBudget: 10_000 },
      async () => Buffer.from(""),
    );
    expect(messages).toEqual([]);
    expect(entries).toEqual([]);
    expect(skipped).toEqual([]);
  });
});

describe("restored message shape", () => {
  it("carries role='tool' and a restore-<i> tool_call_id", async () => {
    const freshness: Record<string, FreshnessEntry> = {
      "a:/x/a.ts": entry("a", "/x/a.ts", 100),
    };
    const picked = selectRestoreFiles(freshness, 0, {
      topK: 1,
      perFileMaxBytes: 1000,
      bytesBudget: 10_000,
    });
    const { messages } = await buildRestoredMessages(
      picked,
      { topK: 1, perFileMaxBytes: 1000, bytesBudget: 10_000 },
      async () => Buffer.from("hello"),
    );
    const m = messages[0] as Message & { tool_call_id?: string };
    expect(m.role).toBe("tool");
    // Synthetic tool_call_id lives in content (array form) or as a loose
    // field on the message; our shape stuffs it into content as a `tool_result`
    // section but also exposes it on the top-level `tool_call_id`.
    const content = m.content;
    if (Array.isArray(content)) {
      const tr = content.find((c) => c.type === "tool_result");
      expect((tr as { tool_use_id?: string } | undefined)?.tool_use_id).toMatch(/^restore-/);
    } else {
      // string form — verify the id is present in content and surfaced via meta.
      expect(content).toMatch(/restore-/);
    }
  });
});
