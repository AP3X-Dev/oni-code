import { describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { readConfig } from "../src/config.js";

describe("config.readConfig", () => {
  it("defaults configRoot to ~/.oni/agent when env unset", () => {
    const cfg = readConfig({});
    expect(cfg.configRoot).toBe(join(homedir(), ".oni", "agent"));
  });

  it("honors ONI_CODING_AGENT_DIR override", () => {
    const cfg = readConfig({ ONI_CODING_AGENT_DIR: "/tmp/some/other/dir" });
    expect(cfg.configRoot.replace(/\\/g, "/")).toContain("/tmp/some/other/dir");
  });

  it("parses truthy/falsy boolean env flags", () => {
    const truthy = readConfig({
      ONI_OFFLINE: "1",
      ONI_SKIP_VERSION_CHECK: "true",
      ONI_TIMING: "yes",
      ONI_HARDWARE_CURSOR: "on",
      ONI_CLEAR_ON_SHRINK: "TRUE",
      ONI_DEV: "1",
    });
    expect(truthy.offline).toBe(true);
    expect(truthy.skipVersionCheck).toBe(true);
    expect(truthy.timing).toBe(true);
    expect(truthy.hardwareCursor).toBe(true);
    expect(truthy.clearOnShrink).toBe(true);
    expect(truthy.devMode).toBe(true);

    const falsy = readConfig({
      ONI_OFFLINE: "0",
      ONI_SKIP_VERSION_CHECK: "false",
      ONI_TIMING: "no",
      ONI_HARDWARE_CURSOR: "off",
      ONI_CLEAR_ON_SHRINK: "",
      ONI_DEV: undefined,
    });
    expect(falsy.offline).toBe(false);
    expect(falsy.skipVersionCheck).toBe(false);
    expect(falsy.timing).toBe(false);
    expect(falsy.hardwareCursor).toBe(false);
    expect(falsy.clearOnShrink).toBe(false);
    expect(falsy.devMode).toBe(false);
  });

  it("VISUAL takes precedence over EDITOR", () => {
    expect(readConfig({ VISUAL: "vim", EDITOR: "nano" }).editor).toBe("vim");
    expect(readConfig({ EDITOR: "nano" }).editor).toBe("nano");
    expect(readConfig({}).editor).toBeUndefined();
  });

  it("surfaces provider API keys", () => {
    const cfg = readConfig({
      ANTHROPIC_API_KEY: "sk-ant-xxx",
      OPENAI_API_KEY: "sk-oai-yyy",
      OPENROUTER_API_KEY: "or-zzz",
    });
    expect(cfg.providerKeys.anthropic).toBe("sk-ant-xxx");
    expect(cfg.providerKeys.openai).toBe("sk-oai-yyy");
    expect(cfg.providerKeys.openrouter).toBe("or-zzz");
  });

  it("loads provider keys from .env without overriding explicit env", () => {
    const dir = mkdtempSync(join(tmpdir(), "oni-config-"));
    try {
      writeFileSync(
        join(dir, ".env"),
        [
          "OPENAI_API_KEY=sk-dotenv",
          "OPENROUTER_API_KEY=or-dotenv",
          "# ignored comment",
          "ANTHROPIC_API_KEY='sk-ant-dotenv'",
        ].join("\n"),
        "utf8",
      );

      const cfg = readConfig(
        { OPENAI_API_KEY: "sk-explicit" },
        { dotEnvCwd: dir },
      );

      expect(cfg.providerKeys.openai).toBe("sk-explicit");
      expect(cfg.providerKeys.openrouter).toBe("or-dotenv");
      expect(cfg.providerKeys.anthropic).toBe("sk-ant-dotenv");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("exposes packageDir when set", () => {
    const cfg = readConfig({ ONI_PACKAGE_DIR: "/nix/store/oni-bundle" });
    expect(cfg.packageDir).toBe("/nix/store/oni-bundle");
  });
});
