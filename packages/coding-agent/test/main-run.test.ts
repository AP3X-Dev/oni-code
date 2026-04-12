import { describe, expect, it } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { run, type MainIO } from "../src/main.js";
import { MockDriver } from "../src/llm-driver.js";

function captureIO(tty = false): { io: MainIO; stdout: () => string; stderr: () => string } {
  let out = "";
  let err = "";
  const io: MainIO = {
    stdout: { write: (s: string) => void (out += s) },
    stderr: { write: (s: string) => void (err += s) },
    stdoutIsTTY: tty,
  };
  return { io, stdout: () => out, stderr: () => err };
}

describe("run (exit-code semantics)", () => {
  it("--version → 0", async () => {
    const cap = captureIO();
    const code = await run(["--version"], cap.io);
    expect(code).toBe(0);
    expect(cap.stdout()).toMatch(/\d+\.\d+\.\d+/);
  });

  it("--help → 0", async () => {
    const cap = captureIO();
    const code = await run(["--help"], cap.io);
    expect(code).toBe(0);
    expect(cap.stdout()).toContain("Usage:");
  });

  it("no args → 0 (prints help)", async () => {
    const cap = captureIO();
    const code = await run([], cap.io);
    expect(code).toBe(0);
  });

  it("unknown flag → 1", async () => {
    const cap = captureIO();
    const code = await run(["--bogus"], cap.io);
    expect(code).toBe(1);
    expect(cap.stderr()).toContain("unknown flag");
  });

  it("missing value for string flag → 1", async () => {
    const cap = captureIO();
    const code = await run(["--provider"], cap.io);
    expect(code).toBe(1);
  });

  it("bad --thinking → 1", async () => {
    const cap = captureIO();
    const code = await run(["--thinking", "extreme"], cap.io);
    expect(code).toBe(1);
  });

  it("subcommand sessions → 0 with output (real dispatch)", async () => {
    const cap = captureIO();
    const code = await run(["sessions"], cap.io);
    // Either 0 (no sessions message) or 0 (table). The real check is that we
    // stopped stubbing.
    expect(code).toBe(0);
    // stdout carries the sessions listing ("no sessions" is the empty default).
    expect(cap.stdout().length).toBeGreaterThan(0);
  });

  it("--list-models → 0 and lists built-in providers", async () => {
    const cap = captureIO();
    const code = await run(["--list-models"], cap.io);
    expect(code).toBe(0);
    expect(cap.stdout()).toContain("anthropic/");
    expect(cap.stdout()).toContain("openai/");
  });

  it("--list-models sonnet filters", async () => {
    const cap = captureIO();
    const code = await run(["--list-models", "sonnet"], cap.io);
    expect(code).toBe(0);
    expect(cap.stdout()).toContain("sonnet");
    expect(cap.stdout()).not.toContain("gpt-4o");
  });

  it("print mode without a driver → 2 with guidance", async () => {
    const cap = captureIO();
    // Isolate configRoot so a user's real auth.json doesn't accidentally
    // resolve a driver on this machine; reset the config cache so the env
    // snapshot doesn't carry ANTHROPIC_API_KEY from the dev shell.
    const { mkdtemp, rm } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const { resetConfigForTests } = await import("../src/config.js");
    const cfgRoot = await mkdtemp(join(tmpdir(), "oni-main-run-no-key-"));
    resetConfigForTests({});
    try {
      const code = await run(["-p", "hello"], cap.io, { configRoot: cfgRoot });
      expect(code).toBe(2);
      expect(cap.stderr()).toMatch(/No API key configured/);
    } finally {
      resetConfigForTests();
      await rm(cfgRoot, { recursive: true, force: true });
    }
  });

  it("print mode with no prompt text → 1", async () => {
    const cap = captureIO();
    const code = await run(["-p"], cap.io, {
      driver: new MockDriver([[{ type: "stop", reason: "end_turn" }]]),
    });
    expect(code).toBe(1);
    expect(cap.stderr()).toMatch(/requires a prompt/);
  });

  it("rpc mode without a driver → 2", async () => {
    const cap = captureIO();
    const { mkdtemp, rm } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const { resetConfigForTests } = await import("../src/config.js");
    const cfgRoot = await mkdtemp(join(tmpdir(), "oni-main-run-rpc-no-key-"));
    resetConfigForTests({});
    try {
      const code = await run(["--mode", "rpc"], cap.io, { configRoot: cfgRoot });
      expect(code).toBe(2);
      expect(cap.stderr()).toMatch(/No API key configured/);
    } finally {
      resetConfigForTests();
      await rm(cfgRoot, { recursive: true, force: true });
    }
  });

  it("interactive (TTY) still refuses without wiring → 2", async () => {
    const cap = captureIO(true);
    const code = await run(["hello"], cap.io);
    expect(code).toBe(2);
    expect(cap.stderr()).toMatch(/TTY session/);
  });

  it("--export emits a warning to stderr", async () => {
    const cap = captureIO();
    await run(["--export", "out.html", "--version"], cap.io);
    expect(cap.stderr()).toContain("--export");
  });
});
