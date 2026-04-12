import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { promises as fs } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AuthStorage } from "../src/auth-storage.js";

const IS_WINDOWS = process.platform === "win32";

async function tree(): Promise<{ path: string; clean: () => Promise<void> }> {
  const root = await mkdtemp(join(tmpdir(), "oni-auth-"));
  return { path: join(root, ".oni", "auth.json"), clean: () => rm(root, { recursive: true, force: true }) };
}

describe("AuthStorage", () => {
  let t: Awaited<ReturnType<typeof tree>>;
  beforeEach(async () => { t = await tree(); });
  afterEach(async () => { await t.clean(); });

  it("read returns {} when file missing", async () => {
    const a = new AuthStorage(t.path);
    expect(await a.read()).toEqual({});
  });

  it("set writes a provider record + get round-trips", async () => {
    const a = new AuthStorage(t.path);
    await a.set("anthropic", { type: "api_key", key: "sk-ant-xxx" });
    expect(await a.get("anthropic")).toEqual({ type: "api_key", key: "sk-ant-xxx" });
  });

  it("set preserves other providers", async () => {
    const a = new AuthStorage(t.path);
    await a.set("anthropic", { type: "api_key", key: "a" });
    await a.set("openai", { type: "api_key", key: "b" });
    expect(await a.read()).toEqual({
      anthropic: { type: "api_key", key: "a" },
      openai: { type: "api_key", key: "b" },
    });
  });

  it("delete removes a provider", async () => {
    const a = new AuthStorage(t.path);
    await a.set("anthropic", { type: "api_key", key: "a" });
    await a.set("openai", { type: "api_key", key: "b" });
    await a.delete("anthropic");
    expect(await a.read()).toEqual({ openai: { type: "api_key", key: "b" } });
  });

  it("file has 0o600 permissions on POSIX", async () => {
    if (IS_WINDOWS) return;
    const a = new AuthStorage(t.path);
    await a.set("anthropic", { type: "api_key", key: "a" });
    const stat = await fs.stat(t.path);
    expect(stat.mode & 0o777).toBe(0o600);
  });

  it("malformed JSON is tolerated (read returns {})", async () => {
    await fs.mkdir(join(t.path, ".."), { recursive: true });
    await fs.writeFile(t.path, "{not-json");
    const a = new AuthStorage(t.path);
    expect(await a.read()).toEqual({});
  });

  it("getValidAccessToken returns api_key directly", async () => {
    const a = new AuthStorage(t.path);
    await a.set("anthropic", { type: "api_key", key: "k" });
    const tok = await a.getValidAccessToken("anthropic", async () => {
      throw new Error("refresher should not be called");
    });
    expect(tok).toBe("k");
  });

  it("getValidAccessToken returns stored oauth token when still fresh", async () => {
    const a = new AuthStorage(t.path);
    const notExpired = Date.now() + 3_600_000;
    await a.set("anthropic", {
      type: "oauth",
      accessToken: "at-1",
      refreshToken: "rt-1",
      expiresAt: notExpired,
    });
    const tok = await a.getValidAccessToken("anthropic", async () => {
      throw new Error("refresher should not be called");
    });
    expect(tok).toBe("at-1");
  });

  it("getValidAccessToken invokes refresher when expired and persists new token", async () => {
    const a = new AuthStorage(t.path);
    await a.set("anthropic", {
      type: "oauth",
      accessToken: "expired",
      refreshToken: "rt-1",
      expiresAt: Date.now() - 1,
    });
    let called = 0;
    const tok = await a.getValidAccessToken("anthropic", async (rec) => {
      called++;
      expect(rec.refreshToken).toBe("rt-1");
      return {
        type: "oauth",
        accessToken: "fresh-token",
        refreshToken: "rt-1",
        expiresAt: Date.now() + 3_600_000,
      };
    });
    expect(called).toBe(1);
    expect(tok).toBe("fresh-token");
    // Persisted to disk.
    expect(await a.get("anthropic")).toMatchObject({ accessToken: "fresh-token" });
  });
});
