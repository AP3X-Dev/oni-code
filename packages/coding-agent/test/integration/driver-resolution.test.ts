import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtemp, rm, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AuthStorage } from "../../src/auth-storage.js";
import { resolveProviderAndKey, type ResolveInputs } from "../../src/driver-resolver.js";
import { run, type MainIO } from "../../src/main.js";

/**
 * Integration test for Item #5: CLI provider/auth flow resolves a driver
 * end-to-end without requiring `deps.driver` injection. Pre-fix, `main.ts`
 * failed with "no provider driver resolved" unless the caller (usually a
 * test) supplied `driver` via `RunDeps` — production CLI had no working
 * path.
 */

function makeIO(): { io: MainIO; stdout: () => string; stderr: () => string } {
  let out = "";
  let err = "";
  const io: MainIO = {
    stdout: { write: (s: string) => void (out += s) },
    stderr: { write: (s: string) => void (err += s) },
    stdoutIsTTY: false,
  };
  return { io, stdout: () => out, stderr: () => err };
}

async function tempRoots(): Promise<{ cwd: string; configRoot: string; clean: () => Promise<void> }> {
  const root = await mkdtemp(join(tmpdir(), "oni-driver-resolve-"));
  const cwd = join(root, "project");
  const configRoot = join(root, "configRoot");
  await mkdir(cwd, { recursive: true });
  await mkdir(configRoot, { recursive: true });
  return { cwd, configRoot, clean: () => rm(root, { recursive: true, force: true }) };
}

describe("resolveProviderAndKey() (Item #5)", () => {
  let t: Awaited<ReturnType<typeof tempRoots>>;
  beforeEach(async () => { t = await tempRoots(); });
  afterEach(async () => { await t.clean(); });

  it("priority 1: --api-key flag wins over env and auth storage", async () => {
    await writeFile(
      join(t.configRoot, "auth.json"),
      JSON.stringify({ anthropic: { type: "api_key", key: "auth-storage-key" } }),
      "utf8",
    );
    const auth = new AuthStorage(join(t.configRoot, "auth.json"));

    const inputs: ResolveInputs = {
      args: { provider: "anthropic", apiKey: "flag-key" },
      providerKeys: { anthropic: "env-key", openai: undefined, openrouter: undefined },
      auth,
    };
    const result = await resolveProviderAndKey(inputs);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.provider).toBe("anthropic");
      expect(result.apiKey).toBe("flag-key");
      expect(result.source).toBe("flag");
    }
  });

  it("priority 2: env var used when no --api-key flag", async () => {
    const inputs: ResolveInputs = {
      args: { provider: "anthropic" },
      providerKeys: { anthropic: "env-key", openai: undefined, openrouter: undefined },
      auth: new AuthStorage(join(t.configRoot, "auth.json")),
    };
    const result = await resolveProviderAndKey(inputs);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.apiKey).toBe("env-key");
      expect(result.source).toBe("env");
    }
  });

  it("priority 3: auth-storage api_key record used when flag and env absent", async () => {
    await writeFile(
      join(t.configRoot, "auth.json"),
      JSON.stringify({ openai: { type: "api_key", key: "auth-openai-key" } }),
      "utf8",
    );
    const auth = new AuthStorage(join(t.configRoot, "auth.json"));

    const inputs: ResolveInputs = {
      args: { provider: "openai" },
      providerKeys: { anthropic: undefined, openai: undefined, openrouter: undefined },
      auth,
    };
    const result = await resolveProviderAndKey(inputs);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.apiKey).toBe("auth-openai-key");
      expect(result.source).toBe("auth");
    }
  });

  it("default provider is anthropic when --provider omitted", async () => {
    const inputs: ResolveInputs = {
      args: {},
      providerKeys: { anthropic: "env-key", openai: undefined, openrouter: undefined },
      auth: new AuthStorage(join(t.configRoot, "auth.json")),
    };
    const result = await resolveProviderAndKey(inputs);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.provider).toBe("anthropic");
  });

  it("returns error with clear message when no key available", async () => {
    const inputs: ResolveInputs = {
      args: { provider: "anthropic" },
      providerKeys: { anthropic: undefined, openai: undefined, openrouter: undefined },
      auth: new AuthStorage(join(t.configRoot, "auth.json")),
    };
    const result = await resolveProviderAndKey(inputs);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain("No API key configured for anthropic");
      expect(result.error).toContain("ANTHROPIC_API_KEY");
      expect(result.error).toContain("oni login");
    }
  });

  it("rejects unknown provider names", async () => {
    const inputs: ResolveInputs = {
      args: { provider: "gemini" },
      providerKeys: { anthropic: undefined, openai: undefined, openrouter: undefined },
      auth: new AuthStorage(join(t.configRoot, "auth.json")),
    };
    const result = await resolveProviderAndKey(inputs);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain("gemini");
    }
  });
});

describe("run() end-to-end: no-key path prints clear error and exits 2 (Item #5)", () => {
  let t: Awaited<ReturnType<typeof tempRoots>>;
  beforeEach(async () => { t = await tempRoots(); });
  afterEach(async () => { await t.clean(); });

  it("print mode without deps.driver and no API key → exit 2, clear stderr", async () => {
    const { io, stderr } = makeIO();
    const { resetConfigForTests } = await import("../../src/config.js");
    // No deps.driver, no env keys, no auth.json — should produce a friendly error.
    resetConfigForTests({});
    try {
      const code = await run(
        ["-p", "hello"],
        io,
        { cwd: t.cwd, configRoot: t.configRoot },
      );
      expect(code).toBe(2);
      expect(stderr()).toContain("No API key configured");
      expect(stderr()).toContain("anthropic");
    } finally {
      resetConfigForTests();
    }
  });
});
