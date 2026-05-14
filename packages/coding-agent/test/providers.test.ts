import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { promises as fs } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BUILTIN_PROVIDERS,
  ShellCredentialDisabledError,
  flattenRegistry,
  mergeProviderRegistries,
  pickApiKey,
  providerRequiresApiKey,
  readModelsConfig,
  resolveConfigValue,
} from "../src/providers.js";
import {
  clearShellCredentialCache,
  resolveShellCredential,
  shellCredentialCacheSize,
} from "../src/providers/shell-credential.js";

async function tree(): Promise<{ root: string; clean: () => Promise<void> }> {
  const root = await mkdtemp(join(tmpdir(), "oni-providers-"));
  return { root, clean: () => rm(root, { recursive: true, force: true }) };
}

describe("resolveConfigValue", () => {
  it("returns env-var value for a recognized env-var pattern", () => {
    expect(resolveConfigValue("FOO_BAR", { FOO_BAR: "the-value" })).toBe("the-value");
  });

  it("returns empty string when env var is unset", () => {
    expect(resolveConfigValue("FOO_BAR", {})).toBe("");
  });

  it("returns literal for non-env-var-looking strings", () => {
    expect(resolveConfigValue("sk-live-abc123", {})).toBe("sk-live-abc123");
  });

  it("shells out with ! prefix when allowShell: true", () => {
    clearShellCredentialCache();
    const out = resolveConfigValue("!echo hi", {}, { allowShell: true });
    expect(out).toMatch(/hi/);
  });

  it("throws ShellCredentialDisabledError when allowShell omitted (default)", () => {
    clearShellCredentialCache();
    expect(() => resolveConfigValue("!echo hi", {})).toThrow(ShellCredentialDisabledError);
  });

  it("ShellCredentialDisabledError carries EPROVIDERS_SHELL_DISABLED code", () => {
    clearShellCredentialCache();
    try {
      resolveConfigValue("!echo hi", {}, { allowShell: false });
      expect.fail("should have thrown");
    } catch (e) {
      expect(e).toBeInstanceOf(ShellCredentialDisabledError);
      expect((e as ShellCredentialDisabledError).code).toBe("EPROVIDERS_SHELL_DISABLED");
    }
  });

  it("caches shell resolution: same command runs execFn once", () => {
    clearShellCredentialCache();
    // Use resolveShellCredential directly (not via resolveConfigValue)
    // so we can inject a synthetic execFn and verify caching semantics.
    let calls = 0;
    const first = resolveShellCredential("my-cmd", {
      allowShell: true,
      execFn: () => { calls++; return "cached-value\n"; },
    });
    const second = resolveShellCredential("my-cmd", {
      allowShell: true,
      execFn: () => { calls++; return "new-value\n"; }, // should NOT be called
    });
    expect(first).toBe("cached-value");
    expect(second).toBe("cached-value");
    expect(calls).toBe(1);
    expect(shellCredentialCacheSize()).toBeGreaterThanOrEqual(1);
  });

  it("empty string pass-through", () => {
    expect(resolveConfigValue("", {})).toBe("");
  });
});

describe("readModelsConfig", () => {
  let t: Awaited<ReturnType<typeof tree>>;
  beforeEach(async () => { t = await tree(); });
  afterEach(async () => { await t.clean(); });

  it("returns undefined when models.json missing", async () => {
    expect(await readModelsConfig(t.root)).toBeUndefined();
  });

  it("parses valid models.json", async () => {
    await fs.writeFile(
      join(t.root, "models.json"),
      JSON.stringify({
        providers: {
          groq: {
            api: "openai-completions",
            baseUrl: "https://api.groq.com/openai/v1",
            apiKey: "GROQ_API_KEY",
            authHeader: true,
            models: [{ id: "llama-3.1-70b-versatile", contextWindow: 128000 }],
          },
        },
      }),
    );
    const cfg = await readModelsConfig(t.root);
    expect(cfg?.providers.groq?.api).toBe("openai-completions");
    expect(cfg?.providers.groq?.models[0]?.id).toBe("llama-3.1-70b-versatile");
  });

  it("returns undefined for malformed JSON shape", async () => {
    await fs.writeFile(join(t.root, "models.json"), JSON.stringify({ oops: 1 }));
    expect(await readModelsConfig(t.root)).toBeUndefined();
  });
});

describe("mergeProviderRegistries", () => {
  it("returns a copy of built-ins when no user config", () => {
    const r = mergeProviderRegistries();
    expect(Object.keys(r).sort()).toEqual(["anthropic", "claude-code", "codex", "openai", "openrouter"]);
  });

  it("user providers override built-in keys and add new ones", () => {
    const r = mergeProviderRegistries({
      providers: {
        anthropic: { api: "anthropic", models: [{ id: "custom-claude" }] },
        groq: { api: "openai-completions", models: [{ id: "llama" }] },
      },
    });
    expect(r.anthropic?.models[0]?.id).toBe("custom-claude");
    expect(r.groq?.models[0]?.id).toBe("llama");
  });
});

describe("flattenRegistry", () => {
  it("flattens built-ins into ModelRecord[]", () => {
    const flat = flattenRegistry(BUILTIN_PROVIDERS);
    const ids = flat.map((m) => `${m.provider}/${m.id}`);
    expect(ids).toContain("anthropic/claude-opus-4-6");
    expect(ids).toContain("codex/default");
    expect(ids).toContain("claude-code/default");
    expect(ids).toContain("openai/gpt-4o");
  });

  it("carries reasoning capability", () => {
    const flat = flattenRegistry(BUILTIN_PROVIDERS);
    const gpt = flat.find((m) => m.id === "gpt-4o");
    expect(gpt?.capabilities?.reasoning).toBe(false);
    const opus = flat.find((m) => m.id === "claude-opus-4-6");
    expect(opus?.capabilities?.reasoning).toBe(true);
  });
});

describe("providerRequiresApiKey", () => {
  it("does not require host API keys for subscription-backed local CLI providers", () => {
    expect(providerRequiresApiKey(BUILTIN_PROVIDERS.codex!)).toBe(false);
    expect(providerRequiresApiKey(BUILTIN_PROVIDERS["claude-code"]!)).toBe(false);
  });
});

describe("pickApiKey", () => {
  it("CLI > auth > env > fallback precedence", () => {
    expect(pickApiKey({ cliApiKey: "cli", authKey: "a", envKey: "e", fallback: "f" })).toBe("cli");
    expect(pickApiKey({ authKey: "a", envKey: "e", fallback: "f" })).toBe("a");
    expect(pickApiKey({ envKey: "e", fallback: "f" })).toBe("e");
    expect(pickApiKey({ fallback: "f" })).toBe("f");
    expect(pickApiKey({})).toBeUndefined();
  });
});
