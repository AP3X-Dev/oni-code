import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { promises as fs } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SettingsManager, deepMergeSettings } from "../src/settings.js";
import { defaultSettings } from "../src/defaults.js";

async function makeTempTree(): Promise<{ cwd: string; configRoot: string; clean: () => Promise<void> }> {
  const root = await mkdtemp(join(tmpdir(), "oni-settings-"));
  const cwd = join(root, "project");
  const configRoot = join(root, "configRoot");
  await fs.mkdir(cwd, { recursive: true });
  await fs.mkdir(configRoot, { recursive: true });
  return { cwd, configRoot, clean: () => rm(root, { recursive: true, force: true }) };
}

describe("deepMergeSettings", () => {
  it("recursively merges plain objects", () => {
    const base = { compaction: { enabled: true, reserve_tokens: 1, keep_recent_tokens: 1 } };
    const over = { compaction: { reserve_tokens: 99 } };
    expect(deepMergeSettings(base as any, over as any)).toEqual({
      compaction: { enabled: true, reserve_tokens: 99, keep_recent_tokens: 1 },
    });
  });

  it("replaces arrays rather than concatenating", () => {
    const base = { packages: ["a", "b"] };
    const over = { packages: ["c"] };
    expect(deepMergeSettings(base as any, over as any)).toEqual({ packages: ["c"] });
  });

  it("override undefined is ignored", () => {
    const base = { theme: "dark" };
    const over = { theme: undefined };
    expect(deepMergeSettings(base as any, over as any)).toEqual({ theme: "dark" });
  });
});

describe("SettingsManager.load", () => {
  let tree: Awaited<ReturnType<typeof makeTempTree>>;
  beforeEach(async () => { tree = await makeTempTree(); });
  afterEach(async () => { await tree.clean(); });

  it("missing files → defaults, no errors", async () => {
    const mgr = new SettingsManager(tree.cwd, tree.configRoot);
    const loaded = await mgr.load();
    expect(loaded.errors).toEqual([]);
    expect(loaded.values).toEqual(defaultSettings());
    expect(loaded.sources).toEqual([]);
  });

  it("global file merges over defaults", async () => {
    await fs.writeFile(
      join(tree.configRoot, "settings.json"),
      JSON.stringify({ theme: "solarized", autocomplete_max_visible: 20 }),
    );
    const loaded = await new SettingsManager(tree.cwd, tree.configRoot).load();
    expect(loaded.errors).toEqual([]);
    expect(loaded.values.theme).toBe("solarized");
    expect(loaded.values.autocomplete_max_visible).toBe(20);
    // Unspecified fields stay at their default.
    expect(loaded.values.default_thinking_level).toBe("off");
  });

  it("project overrides global; arrays replace", async () => {
    await fs.writeFile(
      join(tree.configRoot, "settings.json"),
      JSON.stringify({ theme: "solarized", packages: ["glob-a"] }),
    );
    await fs.mkdir(join(tree.cwd, ".oni"), { recursive: true });
    await fs.writeFile(
      join(tree.cwd, ".oni", "settings.json"),
      JSON.stringify({ theme: "light", packages: ["proj-x"] }),
    );
    const loaded = await new SettingsManager(tree.cwd, tree.configRoot).load();
    expect(loaded.errors).toEqual([]);
    expect(loaded.values.theme).toBe("light");
    expect(loaded.values.packages).toEqual(["proj-x"]);
  });

  it("project settings are discovered when cwd is a subdirectory", async () => {
    await fs.mkdir(join(tree.cwd, ".oni"), { recursive: true });
    await fs.writeFile(
      join(tree.cwd, ".oni", "settings.json"),
      JSON.stringify({ theme: "nested" }),
    );
    const deep = join(tree.cwd, "src", "a", "b");
    await fs.mkdir(deep, { recursive: true });
    const loaded = await new SettingsManager(deep, tree.configRoot).load();
    expect(loaded.values.theme).toBe("nested");
    expect(loaded.projectPath).toBe(join(tree.cwd, ".oni", "settings.json"));
  });

  it("subobject deep-merge preserves unspecified nested fields", async () => {
    await fs.writeFile(
      join(tree.configRoot, "settings.json"),
      JSON.stringify({ compaction: { reserve_tokens: 999 } }),
    );
    const loaded = await new SettingsManager(tree.cwd, tree.configRoot).load();
    expect(loaded.values.compaction.reserve_tokens).toBe(999);
    expect(loaded.values.compaction.enabled).toBe(true);
    expect(loaded.values.compaction.keep_recent_tokens).toBeGreaterThan(0);
  });

  it("malformed JSON → defaults for that tier + drainable error", async () => {
    await fs.writeFile(join(tree.configRoot, "settings.json"), "{this is not json");
    const loaded = await new SettingsManager(tree.cwd, tree.configRoot).load();
    expect(loaded.errors.length).toBe(1);
    expect(loaded.errors[0]).toMatch(/malformed JSON/);
    // Defaults survive.
    expect(loaded.values).toEqual(defaultSettings());
  });

  it("non-object JSON → defaults + error", async () => {
    await fs.writeFile(join(tree.configRoot, "settings.json"), "[1,2,3]");
    const loaded = await new SettingsManager(tree.cwd, tree.configRoot).load();
    expect(loaded.errors.length).toBe(1);
    expect(loaded.values).toEqual(defaultSettings());
  });
});

describe("SettingsManager.get / set", () => {
  let tree: Awaited<ReturnType<typeof makeTempTree>>;
  beforeEach(async () => { tree = await makeTempTree(); });
  afterEach(async () => { await tree.clean(); });

  it("get returns the merged value", async () => {
    await fs.writeFile(
      join(tree.configRoot, "settings.json"),
      JSON.stringify({ theme: "special" }),
    );
    const mgr = new SettingsManager(tree.cwd, tree.configRoot);
    await mgr.load();
    expect(mgr.get("theme")).toBe("special");
  });

  it("get throws when called before load", () => {
    const mgr = new SettingsManager(tree.cwd, tree.configRoot);
    expect(() => mgr.get("theme")).toThrow();
  });

  it("set global writes to configRoot/settings.json and preserves other keys", async () => {
    await fs.writeFile(
      join(tree.configRoot, "settings.json"),
      JSON.stringify({ theme: "old", autocomplete_max_visible: 42 }),
    );
    const mgr = new SettingsManager(tree.cwd, tree.configRoot);
    await mgr.load();
    await mgr.set("theme", "new", "global");
    const written = JSON.parse(
      await fs.readFile(join(tree.configRoot, "settings.json"), "utf8"),
    );
    expect(written.theme).toBe("new");
    expect(written.autocomplete_max_visible).toBe(42);
  });

  it("set project creates .oni/settings.json when absent", async () => {
    const mgr = new SettingsManager(tree.cwd, tree.configRoot);
    await mgr.load();
    await mgr.set("theme", "fresh-proj", "project");
    const written = JSON.parse(
      await fs.readFile(join(tree.cwd, ".oni", "settings.json"), "utf8"),
    );
    expect(written.theme).toBe("fresh-proj");
  });

  it("set invalidates the cached snapshot", async () => {
    const mgr = new SettingsManager(tree.cwd, tree.configRoot);
    await mgr.load();
    await mgr.set("theme", "x", "global");
    expect(() => mgr.get("theme")).toThrow();
    const reloaded = await mgr.load();
    expect(reloaded.values.theme).toBe("x");
  });
});

describe("SettingsManager.watch", () => {
  let tree: Awaited<ReturnType<typeof makeTempTree>>;
  beforeEach(async () => { tree = await makeTempTree(); });
  afterEach(async () => { await tree.clean(); });

  it("emits change after global settings are rewritten", async () => {
    await fs.writeFile(
      join(tree.configRoot, "settings.json"),
      JSON.stringify({ theme: "one" }),
    );
    const mgr = new SettingsManager(tree.cwd, tree.configRoot);
    await mgr.load();
    await mgr.watch();

    const changed = new Promise<void>((resolve) => {
      mgr.once("change", (snap) => {
        expect(snap.values.theme).toBe("two");
        resolve();
      });
    });

    // Wait a tick so chokidar is fully armed.
    await new Promise((r) => setTimeout(r, 100));
    await fs.writeFile(
      join(tree.configRoot, "settings.json"),
      JSON.stringify({ theme: "two" }),
    );

    await Promise.race([
      changed,
      new Promise((_, reject) => setTimeout(() => reject(new Error("watch timed out")), 4000)),
    ]);

    await mgr.close();
  });
});
