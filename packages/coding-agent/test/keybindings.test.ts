import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { promises as fs } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_BINDINGS, RESERVED_IDS, LEGACY_NAME_MIGRATIONS } from "../src/keybindings/default.js";
import {
  KeybindingManager,
  loadKeybindings,
  mergeOverrides,
} from "../src/keybindings/manager.js";

async function tempRoot(): Promise<{ root: string; clean: () => Promise<void> }> {
  const root = await mkdtemp(join(tmpdir(), "oni-kb-"));
  return { root, clean: () => rm(root, { recursive: true, force: true }) };
}

describe("default keybinding map", () => {
  it("includes at least 60 IDs (pi registry size; PRP's '42' was wrong — see DESIGN R1)", () => {
    expect(DEFAULT_BINDINGS.length).toBeGreaterThanOrEqual(60);
  });

  it("contains every RESERVED_IDS id as a default entry", () => {
    const ids = new Set(DEFAULT_BINDINGS.map((b) => b.id));
    for (const reserved of RESERVED_IDS) {
      expect(ids.has(reserved), `default missing reserved id: ${reserved}`).toBe(true);
    }
  });

  it("has the 16 reserved ids documented in PRP §13", () => {
    expect(RESERVED_IDS.size).toBe(16);
  });

  it("no duplicate ids in defaults", () => {
    const ids = DEFAULT_BINDINGS.map((b) => b.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("platform-conditional app.clipboard.pasteImage default", () => {
    const binding = DEFAULT_BINDINGS.find((b) => b.id === "app.clipboard.pasteImage");
    expect(binding).toBeDefined();
    // Either Ctrl+V (POSIX) or Alt+V (Windows) is expected.
    expect(["Ctrl+V", "Alt+V"]).toContain(binding?.keys[0]);
  });

  it("four app.session.* entries ship unbound", () => {
    const unbound = ["app.session.new", "app.session.tree", "app.session.fork", "app.session.resume"];
    for (const id of unbound) {
      const b = DEFAULT_BINDINGS.find((x) => x.id === id);
      expect(b).toBeDefined();
      expect(b?.keys).toEqual([]);
    }
  });
});

describe("mergeOverrides", () => {
  it("applies non-reserved overrides over defaults", () => {
    const { bindings, rejectedReservedOverrides } = mergeOverrides({
      "tui.editor.cursorUp": ["Ctrl+P"],
    });
    expect(bindings["tui.editor.cursorUp"]).toEqual(["Ctrl+P"]);
    expect(rejectedReservedOverrides).toEqual([]);
  });

  it("user context allows overriding reserved ids", () => {
    const { bindings, rejectedReservedOverrides } = mergeOverrides({
      "app.exit": ["Ctrl+Q"],
    });
    expect(bindings["app.exit"]).toEqual(["Ctrl+Q"]);
    expect(rejectedReservedOverrides).toEqual([]);
  });

  it("extension context rejects attempts to override reserved ids", () => {
    const { bindings, rejectedReservedOverrides } = mergeOverrides(
      {
        "app.exit": ["Ctrl+Q"],
        "tui.editor.cursorUp": ["Ctrl+P"],
      },
      { extensionContext: true },
    );
    expect(rejectedReservedOverrides).toEqual(["app.exit"]);
    // Default preserved for the rejected id.
    expect(bindings["app.exit"]).toEqual(["Ctrl+D"]);
    // Non-reserved override still applied.
    expect(bindings["tui.editor.cursorUp"]).toEqual(["Ctrl+P"]);
  });

  it("migrates legacy flat ids via LEGACY_NAME_MIGRATIONS", () => {
    const { bindings, migrated } = mergeOverrides({
      cursorUp: ["Alt+K"],
      interrupt: ["Ctrl+X"],
    });
    expect(bindings["tui.editor.cursorUp"]).toEqual(["Alt+K"]);
    expect(bindings["app.interrupt"]).toEqual(["Ctrl+X"]);
    expect(migrated).toEqual(
      expect.arrayContaining([
        { from: "cursorUp", to: "tui.editor.cursorUp" },
        { from: "interrupt", to: "app.interrupt" },
      ]),
    );
  });

  it("coerces single-string keys to arrays", () => {
    const { bindings } = mergeOverrides({ "app.clear": "Ctrl+Shift+K" });
    expect(bindings["app.clear"]).toEqual(["Ctrl+Shift+K"]);
  });
});

describe("loadKeybindings", () => {
  let t: Awaited<ReturnType<typeof tempRoot>>;
  beforeEach(async () => { t = await tempRoot(); });
  afterEach(async () => { await t.clean(); });

  it("missing file → defaults, no error", async () => {
    const r = await loadKeybindings(join(t.root, "nope.json"));
    expect(r.errors).toEqual([]);
    // Has every default.
    for (const b of DEFAULT_BINDINGS) {
      expect(r.bindings[b.id]).toEqual(b.keys);
    }
  });

  it("malformed JSON → defaults + drainable error", async () => {
    const p = join(t.root, "k.json");
    await fs.writeFile(p, "{broken json");
    const r = await loadKeybindings(p);
    expect(r.errors.length).toBe(1);
    expect(r.bindings["tui.editor.cursorUp"]).toEqual(["Up"]);
  });

  it("valid overrides layer on top of defaults", async () => {
    const p = join(t.root, "k.json");
    await fs.writeFile(p, JSON.stringify({ "tui.editor.cursorUp": ["K"] }));
    const r = await loadKeybindings(p);
    expect(r.errors).toEqual([]);
    expect(r.bindings["tui.editor.cursorUp"]).toEqual(["K"]);
    // Unrelated default preserved.
    expect(r.bindings["app.interrupt"]).toEqual(["Escape"]);
  });
});

describe("KeybindingManager", () => {
  it("keysFor returns a fresh copy (not the internal array)", () => {
    const m = new KeybindingManager({ x: ["a", "b"] });
    const keys = m.keysFor("x");
    keys.push("mutated");
    expect(m.keysFor("x")).toEqual(["a", "b"]);
  });

  it("ids() returns sorted list", () => {
    const m = new KeybindingManager({ c: [], a: [], b: [] });
    expect(m.ids()).toEqual(["a", "b", "c"]);
  });

  it("renderHelp produces a formatted table with unbound marker", () => {
    const m = new KeybindingManager({ "app.session.new": [], "app.exit": ["Ctrl+D"] });
    const out = m.renderHelp();
    expect(out).toMatch(/app\.exit\s+Ctrl\+D/);
    expect(out).toMatch(/app\.session\.new\s+\(unbound\)/);
  });
});

describe("LEGACY_NAME_MIGRATIONS integrity", () => {
  it("every migration target is a real default id", () => {
    const defaults = new Set(DEFAULT_BINDINGS.map((b) => b.id));
    for (const target of Object.values(LEGACY_NAME_MIGRATIONS)) {
      expect(defaults.has(target), `migration target ${target} not in defaults`).toBe(true);
    }
  });
});
