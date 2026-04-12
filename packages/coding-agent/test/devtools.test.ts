import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { DynamicToolRegistry } from "@oni.bot/core/registry";
import { ToolHost } from "../src/tool-host.js";
import { compileCodingAgentGraph } from "../src/graph.js";
import { MockDriver } from "../src/llm-driver.js";
import { maybeStartDevtools } from "../src/devtools.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const DEVTOOLS_SRC = join(HERE, "..", "src", "devtools.ts");

describe("devtools source hygiene (PRP §16: zero import when disabled)", () => {
  it("has NO top-level `import ... from \"@oni.bot/devtools\"` statement", () => {
    const src = readFileSync(DEVTOOLS_SRC, "utf8");
    // Top-level import would be at column 0 with no leading `// `.
    const topLevelImportRe = /^\s*import\s.+from\s+["']@oni\.bot\/devtools["']/m;
    expect(topLevelImportRe.test(src)).toBe(false);
  });

  it("DOES contain a dynamic import() of @oni.bot/devtools", () => {
    const src = readFileSync(DEVTOOLS_SRC, "utf8");
    expect(src).toMatch(/import\(["']@oni\.bot\/devtools["']\)/);
  });
});

describe("maybeStartDevtools", () => {
  let t: { path: string; clean: () => Promise<void> };
  let compiled: Awaited<ReturnType<typeof compileCodingAgentGraph>>["compiled"];
  let checkpointer: Awaited<ReturnType<typeof compileCodingAgentGraph>>["checkpointer"];
  let toolHost: ToolHost;

  beforeEach(async () => {
    const root = await mkdtemp(join(tmpdir(), "oni-devtools-"));
    t = { path: join(root, "s.db"), clean: () => rm(root, { recursive: true, force: true }) };
    toolHost = new ToolHost(new DynamicToolRegistry());
    const out = await compileCodingAgentGraph({
      toolHost,
      driver: new MockDriver([[{ type: "stop", reason: "end_turn" }]]),
      cwd: process.cwd(),
      configRoot: process.cwd(),
      modelName: "mock",
      thinkingLevel: "off",
      dbPath: t.path,
    });
    compiled = out.compiled;
    checkpointer = out.checkpointer;
  });

  afterEach(async () => {
    checkpointer.close();
    await t.clean();
  });

  it("returns null when enabled=false", async () => {
    const r = await maybeStartDevtools({
      enabled: false,
      compiled,
      toolHost,
    });
    expect(r).toBeNull();
  });

  it("boots the server, logs to stderr, exposes url + stop()", async () => {
    const stderr = { written: "", write(s: string) { this.written += s; return true; } };
    const handle = await maybeStartDevtools({
      enabled: true,
      compiled,
      toolHost,
      port: 0, // ephemeral
      stderr,
    });
    try {
      expect(handle).not.toBeNull();
      expect(handle?.url).toMatch(/^http:\/\//);
      expect(stderr.written).toMatch(/devtools:\s+http:\/\//);
    } finally {
      await handle?.stop();
    }
  }, 15_000);
});
