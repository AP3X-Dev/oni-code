import { describe, expect, it } from "vitest";
import { renderMarkdown } from "../../src/modes/interactive/markdown.js";

describe("renderMarkdown (plain mode — tty:false)", () => {
  it("keeps headings as `# text`", () => {
    const out = renderMarkdown("# Hello\n## Sub", { tty: false });
    expect(out).toContain("# Hello");
    expect(out).toContain("## Sub");
  });

  it("strips markdown markers for bold/italic but leaves content", () => {
    const out = renderMarkdown("this is **bold** and *italic* and `code`", { tty: false });
    expect(out).toBe("this is bold and italic and code");
  });

  it("renders bullet lists with • marker", () => {
    const out = renderMarkdown("- alpha\n- beta", { tty: false });
    expect(out).toContain("• alpha");
    expect(out).toContain("• beta");
  });

  it("renders links as `text (url)`", () => {
    const out = renderMarkdown("see [docs](https://example.com/x)", { tty: false });
    expect(out).toContain("docs");
    expect(out).toContain("(https://example.com/x)");
  });

  it("renders fenced code blocks inset with a vertical bar", () => {
    const out = renderMarkdown("before\n```\nlet x = 1;\nlet y = 2;\n```\nafter", { tty: false });
    expect(out).toContain("│ let x = 1;");
    expect(out).toContain("│ let y = 2;");
    expect(out).toContain("before");
    expect(out).toContain("after");
  });

  it("preserves blank lines between paragraphs", () => {
    const out = renderMarkdown("one\n\ntwo", { tty: false });
    expect(out).toBe("one\n\ntwo");
  });
});

describe("renderMarkdown (tty mode adds ANSI)", () => {
  it("injects ANSI escapes when tty:true", () => {
    const out = renderMarkdown("**bold** and *italic*", { tty: true });
    expect(out).toMatch(/\u001b\[/);
  });

  it("inline `code` gets cyan ANSI when tty:true", () => {
    const out = renderMarkdown("see `foo()` here", { tty: true });
    expect(out).toMatch(/\u001b\[36m/);
  });
});
