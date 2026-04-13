import { describe, expect, it } from "vitest";
import {
  normalizeLocations,
  normalizeSymbols,
  extractHover,
} from "../../src/tools/lsp.js";
import { pathToFileURL } from "node:url";
import { join } from "node:path";

const workspaceRoot = process.cwd();

describe("S15 — tool response normalizers", () => {
  it("normalizeLocations: converts 0-based to 1-based and strips workspace URIs to relative paths", () => {
    const abs = join(workspaceRoot, "src", "foo.ts");
    const raw = [
      {
        uri: pathToFileURL(abs).href,
        range: {
          start: { line: 9, character: 3 },
          end: { line: 9, character: 8 },
        },
      },
    ];
    const out = normalizeLocations(raw, workspaceRoot);
    expect(out).toHaveLength(1);
    expect(out[0]!.uri).toBe("src/foo.ts");
    expect(out[0]!.range.start).toEqual({ line: 10, column: 4 });
    expect(out[0]!.range.end).toEqual({ line: 10, column: 9 });
  });

  it("normalizeLocations: single Location (not array) is accepted", () => {
    const abs = join(workspaceRoot, "a.ts");
    const raw = {
      uri: pathToFileURL(abs).href,
      range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
    };
    const out = normalizeLocations(raw, workspaceRoot);
    expect(out).toHaveLength(1);
    expect(out[0]!.range.start).toEqual({ line: 1, column: 1 });
  });

  it("normalizeLocations: LocationLink with targetUri/targetRange is accepted", () => {
    const abs = join(workspaceRoot, "a.ts");
    const raw = [
      {
        targetUri: pathToFileURL(abs).href,
        targetRange: {
          start: { line: 4, character: 0 },
          end: { line: 4, character: 12 },
        },
      },
    ];
    const out = normalizeLocations(raw, workspaceRoot);
    expect(out[0]!.range.start.line).toBe(5);
  });

  it("normalizeLocations: external file:// URI (outside workspace) kept as URI", () => {
    const external = "file:///C:/tmp/other.ts";
    const raw = [
      {
        uri: external,
        range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
      },
    ];
    const out = normalizeLocations(raw, workspaceRoot);
    expect(out[0]!.uri).toBe(external);
  });

  it("normalizeSymbols: sorts by kind then name and maps kind numbers to names", () => {
    const abs = pathToFileURL(join(workspaceRoot, "s.ts")).href;
    const raw = [
      { name: "Zeta", kind: 5, location: { uri: abs, range: range() } },
      { name: "Alpha", kind: 12, location: { uri: abs, range: range() } },
      { name: "Beta", kind: 5, location: { uri: abs, range: range() } },
    ];
    const out = normalizeSymbols(raw, workspaceRoot);
    expect(out.map((s) => s.name)).toEqual(["Beta", "Zeta", "Alpha"]);
    expect(out[0]!.kind).toBe("class");
    expect(out[2]!.kind).toBe("function");
  });

  it("normalizeSymbols: unknown kind falls back to kind_N", () => {
    const raw = [
      {
        name: "x",
        kind: 999,
        location: { uri: pathToFileURL(join(workspaceRoot, "a.ts")).href, range: range() },
      },
    ];
    const out = normalizeSymbols(raw, workspaceRoot);
    expect(out[0]!.kind).toBe("kind_999");
  });

  it("extractHover: string contents", () => {
    expect(extractHover({ contents: "hello" }).contents).toBe("hello");
  });

  it("extractHover: MarkupContent shape", () => {
    expect(
      extractHover({ contents: { kind: "markdown", value: "# title" } }).contents,
    ).toBe("# title");
  });

  it("extractHover: MarkedString array with language fences", () => {
    const out = extractHover({
      contents: [{ language: "ts", value: "const x = 1" }, "some docs"],
    }).contents;
    expect(out).toContain("```ts\nconst x = 1\n```");
    expect(out).toContain("some docs");
  });

  it("extractHover: returns 1-based range when provided", () => {
    const out = extractHover({
      contents: "x",
      range: { start: { line: 4, character: 2 }, end: { line: 4, character: 5 } },
    });
    expect(out.range?.start).toEqual({ line: 5, column: 3 });
  });
});

function range() {
  return {
    start: { line: 0, character: 0 },
    end: { line: 0, character: 1 },
  };
}
