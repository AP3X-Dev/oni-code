import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { LspManager } from "../../src/lsp/manager.js";
import {
  makeLspGotoDefinitionTool,
  makeLspFindReferencesTool,
  makeLspHoverTool,
  makeLspWorkspaceSymbolsTool,
} from "../../src/tools/lsp.js";
import { spawnStdioTransport } from "../../src/lsp/client.js";
import { defaultSettings } from "../../src/defaults.js";
import type { LspSettings } from "../../src/types.js";

/**
 * S15 GATE — spawn a node-based mock LSP server via child_process.spawn
 * through the production `spawnStdioTransport` factory. Exercises the full
 * initialize → request → response → shutdown ladder end-to-end.
 */

const MOCK_SCRIPT = resolve(
  __dirname,
  "..",
  "lsp",
  "fixtures",
  "mock-lsp-server.mjs",
);

function buildSettings(): LspSettings {
  const base = defaultSettings().lsp;
  return {
    ...base,
    servers: {
      mock: {
        name: "mock",
        command: process.execPath,
        args: [MOCK_SCRIPT],
        extensions: [".ts", ".tsx"],
      },
    },
    default_timeout_ms: 5_000,
    default_spawn_timeout_ms: 5_000,
    shutdown_grace_ms: 1_000,
    max_concurrent_servers: 2,
    workspace_symbols_limit: 10,
  };
}

describe("S15 GATE — LSP integration against node-based mock server", () => {
  let workspaceRoot: string;
  let manager: LspManager;

  beforeEach(async () => {
    workspaceRoot = await mkdtemp(join(tmpdir(), "oni-s15-"));
    await writeFile(
      join(workspaceRoot, "foo.ts"),
      "export function foo() {\n  return 1;\n}\n",
      "utf8",
    );
    manager = new LspManager({
      workspaceRoot,
      settings: buildSettings(),
      transportFactory: spawnStdioTransport,
    });
    // Point fixture URIs inside the workspace so relative-path normalization
    // exercises the "strip file:// → relative" branch.
    process.env.ONI_LSP_FIXTURE_URI = pathToFileURL(
      join(workspaceRoot, "foo.ts"),
    ).href;
  });

  afterEach(async () => {
    await manager.shutdownAll().catch(() => {});
    await rm(workspaceRoot, { recursive: true, force: true }).catch(() => {});
    delete process.env.ONI_LSP_FIXTURE_URI;
  });

  it("LspGotoDefinition returns a single workspace-relative location", async () => {
    const tool = makeLspGotoDefinitionTool({
      workspaceRoot,
      resolveManager: () => manager,
    });
    const result = await tool({ file: "foo.ts", line: 1, column: 1 });
    expect(result.success).toBe(true);
    const body = JSON.parse(result.output) as {
      locations: Array<{ uri: string; range: { start: { line: number } } }>;
    };
    expect(body.locations).toHaveLength(1);
    expect(body.locations[0]!.uri).toBe("foo.ts");
    expect(body.locations[0]!.range.start.line).toBe(10);
  });

  it("LspFindReferences returns multiple locations with 1-based positions", async () => {
    const tool = makeLspFindReferencesTool({
      workspaceRoot,
      resolveManager: () => manager,
    });
    const result = await tool({
      file: "foo.ts",
      line: 1,
      column: 1,
      include_declaration: true,
    });
    const body = JSON.parse(result.output) as {
      locations: Array<{ range: { start: { line: number; column: number } } }>;
    };
    expect(body.locations).toHaveLength(2);
    expect(body.locations[0]!.range.start).toEqual({ line: 2, column: 1 });
    expect(body.locations[1]!.range.start).toEqual({ line: 8, column: 3 });
  });

  it("LspHover returns markdown contents + 1-based range", async () => {
    const tool = makeLspHoverTool({
      workspaceRoot,
      resolveManager: () => manager,
    });
    const result = await tool({ file: "foo.ts", line: 1, column: 1 });
    const body = JSON.parse(result.output) as {
      contents: string;
      range?: { start: { line: number; column: number } };
    };
    expect(body.contents).toContain("foo");
    expect(body.contents).toContain("number");
    expect(body.range?.start).toEqual({ line: 1, column: 1 });
  });

  it("LspWorkspaceSymbols returns sorted symbols respecting limit", async () => {
    const tool = makeLspWorkspaceSymbolsTool(
      { workspaceRoot, resolveManager: () => manager },
      50,
    );
    const result = await tool({ query: "foo" });
    const body = JSON.parse(result.output) as {
      symbols: Array<{ name: string; kind: string }>;
    };
    expect(body.symbols).toHaveLength(2);
    // Kind ordering: class (5) before function (12).
    expect(body.symbols[0]!.kind).toBe("class");
    expect(body.symbols[1]!.kind).toBe("function");
  });

  it("LspGotoDefinition against a nonexistent file surfaces a clean error", async () => {
    const tool = makeLspGotoDefinitionTool({
      workspaceRoot,
      resolveManager: () => manager,
    });
    const result = await tool({ file: "missing.ts", line: 1, column: 1 });
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/missing\.ts/);
  });
});
