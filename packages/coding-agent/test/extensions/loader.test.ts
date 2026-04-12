import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { promises as fs } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DynamicToolRegistry } from "@oni.bot/core/registry";
import { ExtensionHost } from "../../src/extensions/runner.js";
import { ToolHost } from "../../src/tool-host.js";
import { extensionNameFromPath, loadExtensionFile, watchExtensionDirs } from "../../src/extensions/loader.js";

function makeHost(): { host: ExtensionHost; toolHost: ToolHost } {
  const toolHost = new ToolHost(new DynamicToolRegistry());
  const host = new ExtensionHost({ toolHost });
  return { host, toolHost };
}

describe("extensionNameFromPath", () => {
  it("strips extension + parent dirs", () => {
    expect(extensionNameFromPath("/a/b/c.ts")).toBe("c");
    expect(extensionNameFromPath("c.ts")).toBe("c");
    expect(extensionNameFromPath("c.tsx")).toBe("c");
    expect(extensionNameFromPath("foo")).toBe("foo");
  });
});

describe("loadExtensionFile via injected importer", () => {
  it("invokes the module's default(setup)(api)", async () => {
    const { host, toolHost } = makeHost();
    const fakeModule = {
      default: async (api: import("../../src/types.js").ExtensionAPI) => {
        api.register_tool({
          name: "fake_tool",
          description: "",
          parameters: { type: "object", properties: {} },
          execute: async () => ({ tool_name: "fake_tool", success: true, output: "ran" }),
        });
      },
    };
    await loadExtensionFile("/tmp/fake.ts", { host, importer: async () => fakeModule });
    expect(toolHost.has("fake_tool")).toBe(true);
  });

  it("throws when the module has no default export", async () => {
    const { host } = makeHost();
    const fakeModule = { default: undefined as unknown as (api: import("../../src/types.js").ExtensionAPI) => void };
    await expect(
      loadExtensionFile("/tmp/no-default.ts", { host, importer: async () => fakeModule }),
    ).rejects.toThrow(/default export/);
  });
});

describe("watchExtensionDirs (hot-reload)", () => {
  let dir: string;
  let cleanup: () => Promise<void> = async () => {};
  beforeEach(async () => {
    const root = await mkdtemp(join(tmpdir(), "oni-ext-"));
    dir = root;
    cleanup = async () => { await rm(root, { recursive: true, force: true }); };
  });
  afterEach(async () => { await cleanup(); });

  it("registers a tool on file add, then unregisters on unlink", async () => {
    const { host, toolHost } = makeHost();
    // Injected importer reads the file off disk; we fake the module instead
    // to avoid needing compiled TS at runtime.
    const currentBody = "add";
    const importer = async () => ({
      default: async (api: import("../../src/types.js").ExtensionAPI) => {
        api.register_tool({
          name: `tool_${currentBody}`,
          description: "",
          parameters: { type: "object", properties: {} },
          execute: async () => ({ tool_name: `tool_${currentBody}`, success: true, output: "" }),
        });
      },
    });

    const watcher = await watchExtensionDirs({
      host,
      dirs: [dir],
      debounceMs: 100,
      importer,
    });

    try {
      const path = join(dir, "ext.ts");
      await fs.writeFile(path, "// extension body");

      // Wait for add event to settle (awaitWriteFinish + load).
      await waitUntil(() => toolHost.has("tool_add"), 8000);
      expect(toolHost.has("tool_add")).toBe(true);

      await fs.unlink(path);
      await waitUntil(() => !toolHost.has("tool_add"), 8000);
      expect(toolHost.has("tool_add")).toBe(false);
    } finally {
      await watcher.close();
    }
  }, 20_000);
});

async function waitUntil(pred: () => boolean, timeoutMs: number): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (pred()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`waitUntil timed out after ${timeoutMs}ms`);
}
