import { describe, expect, it } from "vitest";
import { normalizeContent } from "../../src/tools/fuzzy-normalizer.js";

describe("fuzzy normalizer (S03)", () => {
  it("returns input unchanged and empty applied[] for pure-ASCII pristine input", () => {
    const res = normalizeContent("hello world\nline two\n");
    expect(res.normalized).toBe("hello world\nline two\n");
    expect(res.applied).toEqual([]);
  });

  it("records nfkc when the input contains compatibility-decomposable characters", () => {
    // U+FB01 LATIN SMALL LIGATURE FI → "fi" under NFKC
    const res = normalizeContent("of\uFB01ce");
    expect(res.normalized).toBe("office"); // "of" + "fi" (from ligature) + "ce"
    expect(res.applied).toContain("nfkc");
  });

  it("records smart_quotes when curly quotes are folded to ASCII", () => {
    const res = normalizeContent("\u201Chello\u201D \u2018world\u2019");
    expect(res.normalized).toBe('"hello" \'world\'');
    expect(res.applied).toContain("smart_quotes");
  });

  it("records dashes when em/en dashes are folded to hyphen-minus", () => {
    const res = normalizeContent("a\u2014b\u2013c");
    expect(res.normalized).toBe("a-b-c");
    expect(res.applied).toContain("dashes");
  });

  it("records space_classes when NBSP or other unicode spaces appear", () => {
    const res = normalizeContent("foo\u00A0bar\u2003baz");
    expect(res.normalized).toBe("foo bar baz");
    expect(res.applied).toContain("space_classes");
  });

  it("records trailing_ws when lines end with spaces or tabs", () => {
    const res = normalizeContent("line1   \nline2\t\n");
    expect(res.normalized).toBe("line1\nline2\n");
    expect(res.applied).toContain("trailing_ws");
  });

  it("composes multiple normalizations in a single pass", () => {
    const res = normalizeContent("\u201Cfoo\u201D\u2014\u00A0bar   \n");
    expect(res.normalized).toBe('"foo"- bar\n');
    expect(res.applied).toEqual(
      expect.arrayContaining(["smart_quotes", "dashes", "space_classes", "trailing_ws"]),
    );
  });

  it("is idempotent when applied twice to the same input", () => {
    const first = normalizeContent("\u201Cx\u201D\u2014y");
    const second = normalizeContent(first.normalized);
    expect(second.normalized).toBe(first.normalized);
    expect(second.applied).toEqual([]);
  });
});
