import { describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const PKG_DIR = join(HERE, "..");
const CLI = join(PKG_DIR, "dist", "cli.js");
const PKG_VERSION = JSON.parse(
  readFileSync(join(PKG_DIR, "package.json"), "utf8"),
).version as string;

describe("oni CLI smoke", () => {
  it("--version prints package version and exits 0", () => {
    const out = execFileSync(process.execPath, [CLI, "--version"], {
      encoding: "utf8",
    });
    expect(out.trim()).toBe(PKG_VERSION);
  });

  it("-v is an alias for --version", () => {
    const out = execFileSync(process.execPath, [CLI, "-v"], { encoding: "utf8" });
    expect(out.trim()).toBe(PKG_VERSION);
  });

  it("--help prints usage and lists every flag", () => {
    const out = execFileSync(process.execPath, [CLI, "--help"], {
      encoding: "utf8",
    });
    expect(out).toMatch(/Usage:/);
    // Every documented long flag should appear in the help text.
    const requiredFlags = [
      "--help",
      "--version",
      "--mode",
      "--print",
      "--continue",
      "--resume",
      "--session",
      "--fork",
      "--no-session",
      "--session-dir",
      "--provider",
      "--model",
      "--api-key",
      "--thinking",
      "--system-prompt",
      "--append-system-prompt",
      "--tools",
      "--no-tools",
      "--models",
      "--extension",
      "--no-extensions",
      "--skill",
      "--no-skills",
      "--prompt-template",
      "--no-prompt-templates",
      "--theme",
      "--no-themes",
      "--export",
      "--list-models",
      "--offline",
      "--verbose",
      "--dev",
    ];
    for (const f of requiredFlags) {
      expect(out, `help missing ${f}`).toContain(f);
    }
  });
});
