import { describe, expect, it } from "vitest";
import { DynamicToolRegistry } from "@oni.bot/core/registry";
import { ToolHost } from "../../src/tool-host.js";
import { registerBuiltinTools } from "../../src/tools/index.js";
import { DeferredToolRegistry } from "../../src/tools/deferred-registry.js";
import { createRollbackLedger } from "../../src/rollback-ledger.js";
import { defaultSettings } from "../../src/defaults.js";

/**
 * Host-wiring consolidation — verifies that registerBuiltinTools adds the
 * Phase 6 tool surfaces (LSP / Web / Monitor / BackgroundBash / ToolSearch)
 * only when the corresponding deps are provided, and keeps them absent
 * otherwise. Complements prior slices' own unit/integration coverage.
 */

function baseCtx() {
  const settings = defaultSettings();
  return {
    settings,
    rollbackLedger: createRollbackLedger({
      maxBytesPerFile: settings.edit.max_ledger_bytes_per_file,
    }),
    cwd: process.cwd(),
  };
}

describe("registerBuiltinTools — capability-gated wiring", () => {
  it("without Phase 6 deps, the new tools are absent", () => {
    const host = new ToolHost();
    registerBuiltinTools(host, baseCtx());
    const names = host.list();
    expect(names).not.toContain("LspGotoDefinition");
    expect(names).not.toContain("WebFetch");
    expect(names).not.toContain("Monitor");
    expect(names).not.toContain("ToolSearch");
  });

  it("lspDeps wired → 4 LSP tools registered", () => {
    const host = new ToolHost();
    registerBuiltinTools(host, {
      ...baseCtx(),
      lspDeps: { workspaceRoot: process.cwd(), resolveManager: () => null },
    });
    const names = host.list();
    expect(names).toContain("LspGotoDefinition");
    expect(names).toContain("LspFindReferences");
    expect(names).toContain("LspHover");
    expect(names).toContain("LspWorkspaceSymbols");
  });

  it("webDeps wired → WebFetch + WebSearch registered", () => {
    const host = new ToolHost();
    const settings = defaultSettings();
    registerBuiltinTools(host, {
      ...baseCtx(),
      webDeps: { settings: () => settings.web },
    });
    const names = host.list();
    expect(names).toContain("WebFetch");
    expect(names).toContain("WebSearch");
  });

  it("backgroundTasksDeps wired → Monitor + BackgroundBashList + BackgroundBashKill registered", () => {
    const host = new ToolHost();
    registerBuiltinTools(host, {
      ...baseCtx(),
      backgroundTasksDeps: { runtime: () => null },
    });
    const names = host.list();
    expect(names).toContain("Monitor");
    expect(names).toContain("BackgroundBashList");
    expect(names).toContain("BackgroundBashKill");
  });

  it("toolSearchDeps wired → ToolSearch registered + callable against the target registry", async () => {
    const host = new ToolHost();
    const deferred = new DeferredToolRegistry();
    registerBuiltinTools(host, {
      ...baseCtx(),
      toolSearchDeps: {
        registry: () => deferred,
        target: () => host,
      },
    });
    expect(host.list()).toContain("ToolSearch");
    // Add a deferred entry, then invoke ToolSearch via the host.
    deferred.add({
      name: "deferred_widget",
      description: "a test widget",
      parameters: { type: "object", properties: {} },
      handler: async () => ({
        tool_name: "deferred_widget",
        success: true,
        output: "ok",
        class: "ok",
      }),
    });
    const handler = host.getHandler("ToolSearch");
    expect(handler).toBeDefined();
    const res = await handler!({ query: "widget" }, {});
    expect(res.success).toBe(true);
    const parsed = JSON.parse(res.output as string);
    expect(parsed.tools.map((t: { name: string }) => t.name)).toContain("deferred_widget");
    // Promotion side-effect on the target host.
    expect(host.list()).toContain("deferred_widget");
  });

  it("plain DynamicToolRegistry (no ToolHost) also accepts Phase 6 wiring", () => {
    const reg = new DynamicToolRegistry();
    registerBuiltinTools(reg, {
      ...baseCtx(),
      lspDeps: { workspaceRoot: process.cwd(), resolveManager: () => null },
      backgroundTasksDeps: { runtime: () => null },
    });
    const names = reg.list();
    expect(names).toContain("LspGotoDefinition");
    expect(names).toContain("Monitor");
  });
});
