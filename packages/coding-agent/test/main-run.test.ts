import { describe, expect, it } from "vitest";
import { run, type MainIO } from "../src/main.js";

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

  it("print mode → 2 (not yet implemented stub)", async () => {
    const cap = captureIO();
    const code = await run(["-p", "hello"], cap.io);
    expect(code).toBe(2);
    expect(cap.stderr()).toMatch(/mode "print"/);
  });

  it("rpc mode → 2 (not yet implemented stub)", async () => {
    const cap = captureIO();
    const code = await run(["--mode", "rpc"], cap.io);
    expect(code).toBe(2);
    expect(cap.stderr()).toMatch(/mode "rpc"/);
  });

  it("interactive (TTY) → 2 (not yet implemented stub)", async () => {
    const cap = captureIO(true);
    const code = await run(["hello"], cap.io);
    expect(code).toBe(2);
    expect(cap.stderr()).toMatch(/mode "interactive"/);
  });

  it("--export emits a warning to stderr", async () => {
    const cap = captureIO();
    await run(["--export", "out.html", "--version"], cap.io);
    expect(cap.stderr()).toContain("--export");
  });
});
