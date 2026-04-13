import { describe, expect, it } from "vitest";
import { defaultSettings } from "../../src/defaults.js";

describe("S15 — LspSettings defaults", () => {
  it("seeds typescript / python / rust / go configs", () => {
    const s = defaultSettings();
    expect(Object.keys(s.lsp.servers).sort()).toEqual([
      "go",
      "python",
      "rust",
      "typescript",
    ]);
    expect(s.lsp.servers.typescript.extensions).toContain(".ts");
    expect(s.lsp.servers.typescript.extensions).toContain(".tsx");
    expect(s.lsp.servers.python.extensions).toEqual([".py"]);
    expect(s.lsp.servers.rust.extensions).toEqual([".rs"]);
    expect(s.lsp.servers.go.extensions).toEqual([".go"]);
  });

  it("applies sensible timeout + cap defaults", () => {
    const s = defaultSettings();
    expect(s.lsp.default_timeout_ms).toBeGreaterThanOrEqual(1_000);
    expect(s.lsp.default_spawn_timeout_ms).toBeGreaterThanOrEqual(
      s.lsp.default_timeout_ms,
    );
    expect(s.lsp.shutdown_grace_ms).toBeGreaterThan(0);
    expect(s.lsp.max_concurrent_servers).toBeGreaterThanOrEqual(1);
    expect(s.lsp.workspace_symbols_limit).toBeGreaterThanOrEqual(10);
    expect(s.lsp.max_stderr_bytes).toBeGreaterThanOrEqual(1024);
  });

  it("every seed config lists at least one extension and a command", () => {
    const s = defaultSettings();
    for (const [name, cfg] of Object.entries(s.lsp.servers)) {
      expect(cfg.name).toBe(name);
      expect(cfg.command.length).toBeGreaterThan(0);
      expect(cfg.extensions.length).toBeGreaterThan(0);
      for (const ext of cfg.extensions) {
        expect(ext.startsWith(".")).toBe(true);
        expect(ext).toBe(ext.toLowerCase());
      }
    }
  });
});
