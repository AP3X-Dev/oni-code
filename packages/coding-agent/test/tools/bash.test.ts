import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtemp, rm, readFile as rfFs } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promises as fs } from "node:fs";
import { BashController, bashOnce, sanitizeShellOutput } from "../../src/tools/bash.js";

const IS_WINDOWS = process.platform === "win32";

async function tree(): Promise<{ root: string; clean: () => Promise<void> }> {
  const root = await mkdtemp(join(tmpdir(), "oni-bash-"));
  return { root, clean: () => rm(root, { recursive: true, force: true }) };
}

describe("sanitizeShellOutput", () => {
  it("strips CSI color codes", () => {
    const cleaned = sanitizeShellOutput("\u001b[31mred\u001b[0m text");
    expect(cleaned).toBe("red text");
  });

  it("converts CRLF to LF and drops stray CR", () => {
    const cleaned = sanitizeShellOutput("line1\r\nline2\rPROGRESS");
    expect(cleaned).toBe("line1\nline2PROGRESS");
  });

  it("replaces C0 control bytes (except \\n and \\t) with ·", () => {
    const cleaned = sanitizeShellOutput("hi\u0000there\u0007\tok\n");
    expect(cleaned).toBe("hi·there·\tok\n");
  });

  it("strips OSC 0 (set-window-title) sequences", () => {
    const cleaned = sanitizeShellOutput("pre\u001b]0;title\u0007post");
    expect(cleaned).toBe("prepost");
  });
});

describe("BashController.exec", () => {
  it("runs a simple command and captures stdout + exit_code", async () => {
    const bc = new BashController();
    const r = await bc.exec({ command: "echo hello" });
    const parsed = JSON.parse(r.output);
    expect(r.success).toBe(true);
    expect(parsed.stdout.trim()).toBe("hello");
    expect(parsed.exit_code).toBe(0);
    expect(parsed.cancelled).toBe(false);
    expect(parsed.truncated).toBe(false);
  });

  it("captures stderr separately", async () => {
    const bc = new BashController();
    const cmd = IS_WINDOWS ? "echo oops 1>&2" : "echo oops >&2";
    const r = await bc.exec({ command: cmd });
    const parsed = JSON.parse(r.output);
    expect(parsed.stderr.trim()).toBe("oops");
  });

  it("non-zero exit_code surfaces as success=false with error text", async () => {
    const bc = new BashController();
    const cmd = IS_WINDOWS ? "exit 7" : "exit 7";
    const r = await bc.exec({ command: cmd });
    expect(r.success).toBe(false);
    const parsed = JSON.parse(r.output);
    expect(parsed.exit_code).toBe(7);
    expect(r.error).toMatch(/exit 7/);
  });

  it("rejects empty command", async () => {
    const r = await new BashController().exec({ command: "" });
    expect(r.success).toBe(false);
    expect(r.error).toMatch(/required|EBADARG/);
  });

  it("timeout fires and sets cancelled/timed_out", async () => {
    const bc = new BashController();
    const cmd = IS_WINDOWS ? "ping -n 5 127.0.0.1 > NUL" : "sleep 3";
    const r = await bc.exec({ command: cmd, timeout_ms: 200 });
    const parsed = JSON.parse(r.output);
    expect(r.success).toBe(false);
    expect(parsed.cancelled).toBe(true);
    expect(r.error).toMatch(/timed out/);
  });

  it("abort signal cancels the child and returns cancelled:true", async () => {
    const bc = new BashController();
    const ac = new AbortController();
    const cmd = IS_WINDOWS ? "ping -n 5 127.0.0.1 > NUL" : "sleep 3";
    setTimeout(() => ac.abort(), 100);
    const r = await bc.exec({ command: cmd, signal: ac.signal, timeout_ms: 5000 });
    const parsed = JSON.parse(r.output);
    expect(parsed.cancelled).toBe(true);
  });

  it("streams chunks via onUpdate", async () => {
    const bc = new BashController();
    const chunks: string[] = [];
    await bc.exec({
      command: "echo one && echo two",
      onUpdate: (s) => chunks.push(s),
    });
    const joined = chunks.join("");
    expect(joined).toContain("one");
    expect(joined).toContain("two");
  });

  it("honors shellPath override when provided", async () => {
    if (IS_WINDOWS) return; // skip on win32 — no reliable alt shell guaranteed.
    const bc = new BashController({ shellPath: "/bin/sh" });
    const r = await bc.exec({ command: "echo $0" });
    const parsed = JSON.parse(r.output);
    expect(parsed.stdout).toContain("sh");
  });

  it("prepends shellCommandPrefix (prefix runs before command)", async () => {
    // Use a two-echo sequence so the test doesn't depend on env-var
    // late-binding quirks (cmd.exe expands %VAR% at parse time, so
    // `set X=1 & echo %X%` can't read X in the same cmd /c invocation).
    const bc = new BashController({ shellCommandPrefix: "echo PRE" });
    const r = await bc.exec({ command: "echo POST" });
    const parsed = JSON.parse(r.output);
    expect(parsed.stdout).toMatch(/PRE[\s\S]*POST/);
  });

  it("writes overflow tail to tmp file and returns full_output_path", async () => {
    const t = await tree();
    try {
      // Generate >100KB of output.
      const cmd = IS_WINDOWS
        ? 'for /L %i in (1,1,2000) do @echo aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
        : 'for i in $(seq 1 2000); do echo aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa; done';
      const bc = new BashController({ cwd: t.root });
      const r = await bc.exec({ command: cmd, timeout_ms: 15000 });
      const parsed = JSON.parse(r.output);
      expect(parsed.truncated).toBe(true);
      expect(parsed.full_output_path).toBeTruthy();
      const contents = await rfFs(parsed.full_output_path, "utf8");
      expect(contents.length).toBeGreaterThan(100_000 * 0.5);
    } finally {
      await t.clean();
    }
  }, 20_000);

  it("controller cwd is honored on subprocess", async () => {
    const t = await tree();
    try {
      await fs.writeFile(join(t.root, "marker.txt"), "hi");
      const bc = new BashController({ cwd: t.root });
      const cmd = IS_WINDOWS ? "dir /b" : "ls";
      const r = await bc.exec({ command: cmd });
      const parsed = JSON.parse(r.output);
      expect(parsed.stdout).toContain("marker.txt");
    } finally {
      await t.clean();
    }
  });
});

describe("bashOnce", () => {
  it("is a thin wrapper over BashController", async () => {
    const r = await bashOnce({ command: "echo wrapped" });
    expect(r.success).toBe(true);
    expect(JSON.parse(r.output).stdout).toContain("wrapped");
  });
});
