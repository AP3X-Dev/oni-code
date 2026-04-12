import { afterEach, beforeEach, describe, expect, it } from "vitest";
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

async function tempRoots(): Promise<{ cwd: string; configRoot: string; clean: () => Promise<void> }> {
  const root = await mkdtemp(join(tmpdir(), "oni-e2e-"));
  const cwd = join(root, "project");
  const configRoot = join(root, "configRoot");
  const { promises: fs } = await import("node:fs");
  await fs.mkdir(cwd, { recursive: true });
  await fs.mkdir(configRoot, { recursive: true });
  return { cwd, configRoot, clean: () => rm(root, { recursive: true, force: true }) };
}

describe("run (print mode end-to-end with MockDriver)", () => {
  let t: Awaited<ReturnType<typeof tempRoots>>;
  beforeEach(async () => { t = await tempRoots(); });
  afterEach(async () => { await t.clean(); });

  it("-p \"hello\" drives a one-shot turn and writes text to stdout (text mode)", async () => {
    const cap = captureIO();
    const driver = new MockDriver([
      [
        { type: "text_delta", text: "hi " },
        { type: "text_delta", text: "there" },
        { type: "stop", reason: "end_turn" },
      ],
    ]);
    const code = await run(
      ["-p", "hello"],
      cap.io,
      { driver, cwd: t.cwd, configRoot: t.configRoot },
    );
    expect(code).toBe(0);
    expect(cap.stdout()).toBe("hi there");
  });

  it("--mode json emits NDJSON events with message_start/text_delta/turn_end/message_end", async () => {
    const cap = captureIO();
    const driver = new MockDriver([
      [
        { type: "text_delta", text: "ok" },
        { type: "stop", reason: "end_turn" },
      ],
    ]);
    const code = await run(
      ["--mode", "json", "hello"],
      cap.io,
      { driver, cwd: t.cwd, configRoot: t.configRoot },
    );
    expect(code).toBe(0);
    const lines = cap.stdout().split("\n").filter(Boolean).map((l) => JSON.parse(l));
    const types = lines.map((l) => l.type);
    expect(types[0]).toBe("message_start");
    expect(types).toContain("turn_start");
    expect(types).toContain("text_delta");
    expect(types).toContain("turn_end");
    expect(types[types.length - 1]).toBe("message_end");
  });
});

describe("run (rpc mode end-to-end with MockDriver + stdin lines)", () => {
  let t: Awaited<ReturnType<typeof tempRoots>>;
  beforeEach(async () => { t = await tempRoots(); });
  afterEach(async () => { await t.clean(); });

  async function* linesFrom(arr: string[]): AsyncIterable<string> {
    for (const l of arr) yield l;
  }

  it("sends a prompt command and receives turn_start/text_delta/turn_end events in order", async () => {
    const cap = captureIO();
    const driver = new MockDriver([
      [
        { type: "text_delta", text: "pong" },
        { type: "stop", reason: "end_turn" },
      ],
    ]);
    const code = await run(
      ["--mode", "rpc"],
      cap.io,
      {
        driver,
        cwd: t.cwd,
        configRoot: t.configRoot,
        stdinLines: linesFrom([
          JSON.stringify({ id: "p1", type: "prompt", text: "ping" }),
        ]),
      },
    );
    expect(code).toBe(0);
    const events = cap.stdout().split("\n").filter(Boolean).map((l) => JSON.parse(l));
    const types = events.map((e) => e.type);
    expect(types[0]).toBe("agent_start");
    expect(types).toContain("turn_start");
    expect(types).toContain("text_delta");
    expect(types).toContain("turn_end");
    expect(types[types.length - 1]).toBe("agent_end");
    // prompt response id correlation.
    const responses = events.filter((e) => e.type === "response");
    expect(responses[0]?.id).toBe("p1");
    expect(responses[0]?.success).toBe(true);
  }, 15_000);

  it("ordering: turn_start precedes text_delta precedes turn_end", async () => {
    const cap = captureIO();
    const driver = new MockDriver([
      [
        { type: "text_delta", text: "a" },
        { type: "text_delta", text: "b" },
        { type: "stop", reason: "end_turn" },
      ],
    ]);
    await run(
      ["--mode", "rpc"],
      cap.io,
      {
        driver,
        cwd: t.cwd,
        configRoot: t.configRoot,
        stdinLines: linesFrom([JSON.stringify({ id: "p2", type: "prompt", text: "x" })]),
      },
    );
    const events = cap.stdout().split("\n").filter(Boolean).map((l) => JSON.parse(l));
    const idx = (t: string) => events.findIndex((e) => e.type === t);
    expect(idx("turn_start")).toBeLessThan(idx("text_delta"));
    expect(idx("text_delta")).toBeLessThan(idx("turn_end"));
  }, 15_000);
});
