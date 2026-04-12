import { describe, expect, it } from "vitest";
import { detectSensitive, BUILTIN_SENSITIVE_PATTERNS } from "../../src/permissions/sensitive.js";
import type { SafetyResult } from "../../src/tools/bash-safety.js";

describe("S05 — BUILTIN_SENSITIVE_PATTERNS", () => {
  it("covers the 9 patterns from the spec", () => {
    expect(BUILTIN_SENSITIVE_PATTERNS).toContain("**/.ssh/**");
    expect(BUILTIN_SENSITIVE_PATTERNS).toContain("**/.env*");
    expect(BUILTIN_SENSITIVE_PATTERNS).toContain("**/.aws/**");
    expect(BUILTIN_SENSITIVE_PATTERNS).toContain("**/credentials*");
    expect(BUILTIN_SENSITIVE_PATTERNS).toContain("**/*.key");
    expect(BUILTIN_SENSITIVE_PATTERNS).toContain("**/*.pem");
    expect(BUILTIN_SENSITIVE_PATTERNS).toContain("**/*.pfx");
    expect(BUILTIN_SENSITIVE_PATTERNS).toContain("**/*.p12");
    expect(BUILTIN_SENSITIVE_PATTERNS).toContain("**/.oni/**");
  });
});

describe("S05 — detectSensitive (path args)", () => {
  it("hits .ssh/**", () => {
    const hits = detectSensitive("read_file", { path: "/home/u/.ssh/id_rsa" });
    expect(hits).toContain("**/.ssh/**");
  });

  it("hits .env*", () => {
    expect(detectSensitive("read_file", { path: "/proj/.env.local" })).toContain("**/.env*");
    expect(detectSensitive("read_file", { path: "/proj/.env" })).toContain("**/.env*");
  });

  it("hits .aws/** and credentials*", () => {
    expect(detectSensitive("read_file", { path: "/home/u/.aws/config" })).toContain("**/.aws/**");
    expect(detectSensitive("read_file", { path: "/home/u/credentials.json" })).toContain(
      "**/credentials*",
    );
  });

  it("hits key / pem / pfx / p12", () => {
    expect(detectSensitive("read_file", { path: "/x/id.key" })).toContain("**/*.key");
    expect(detectSensitive("read_file", { path: "/x/server.pem" })).toContain("**/*.pem");
    expect(detectSensitive("read_file", { path: "/x/cert.pfx" })).toContain("**/*.pfx");
    expect(detectSensitive("read_file", { path: "/x/cert.p12" })).toContain("**/*.p12");
  });

  it("hits .oni/**", () => {
    expect(detectSensitive("read_file", { path: "/proj/.oni/settings.json" })).toContain(
      "**/.oni/**",
    );
  });

  it("non-sensitive path: empty hits", () => {
    expect(detectSensitive("read_file", { path: "/proj/src/main.ts" })).toEqual([]);
  });

  it("custom extension patterns merge with built-ins", () => {
    const hits = detectSensitive(
      "read_file",
      { path: "/proj/secrets/foo.token" },
      ["**/secrets/**"],
    );
    expect(hits).toContain("**/secrets/**");
  });

  it("no args / wrong args: empty hits (no exceptions)", () => {
    expect(detectSensitive("read_file", null)).toEqual([]);
    expect(detectSensitive("read_file", {})).toEqual([]);
    expect(detectSensitive("read_file", { unrelated: 42 })).toEqual([]);
  });
});

describe("S05 — detectSensitive (bash safety integration)", () => {
  it("bash safety destructive hit surfaces as sensitive", () => {
    const safety: SafetyResult = {
      flagged: true,
      hits: [{ name: "rm-rf-root", severity: "destructive", match: "rm -rf /" }],
      worst: "destructive",
      decision: "warn",
    };
    const hits = detectSensitive("bash", { command: "rm -rf /" }, [], safety);
    expect(hits).toContain("bash:rm-rf-root");
  });

  it("bash safety fatal surfaces; suspicious does NOT", () => {
    const safety: SafetyResult = {
      flagged: true,
      hits: [
        { name: "fork-bomb", severity: "fatal", match: ":(){:|:&};:" },
        { name: "sudo-rm-rf", severity: "suspicious", match: "sudo rm -rf" },
      ],
      worst: "fatal",
      decision: "deny",
    };
    const hits = detectSensitive("bash", { command: "x" }, [], safety);
    expect(hits).toContain("bash:fork-bomb");
    expect(hits).not.toContain("bash:sudo-rm-rf");
  });

  it("bash without safety result: no hits from safety (args-only path check)", () => {
    const hits = detectSensitive("bash", { command: "echo hi" });
    expect(hits).toEqual([]);
  });
});
