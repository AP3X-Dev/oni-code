import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  ClaudeCodeDriver,
  mapClaudeCodeJsonEvent,
  resolveClaudeCodeSpawnCommand,
} from "../../src/drivers/claude-code.js";
import type { DriverEvent, DriverRequest } from "../../src/llm-driver.js";

const baseReq: DriverRequest = {
  system: "system prompt",
  messages: [{ role: "user", content: "hello from test" }],
  tools: [],
  model: "claude-code/sonnet",
  thinking: "medium",
};

async function collectEvents(stream: AsyncIterable<DriverEvent>): Promise<DriverEvent[]> {
  const events: DriverEvent[] = [];
  for await (const event of stream) events.push(event);
  return events;
}

function withEnv<T>(key: string, value: string, fn: () => T): T {
  const previous = process.env[key];
  process.env[key] = value;
  try {
    return fn();
  } finally {
    if (previous === undefined) delete process.env[key];
    else process.env[key] = previous;
  }
}

function createFakeClaudeCommand(script: string): { root: string; command: string } {
  const root = mkdtempSync(join(tmpdir(), "oni-claude-live-"));
  const scriptPath = join(root, "fake-claude.js");
  writeFileSync(scriptPath, script);

  if (process.platform === "win32") {
    const command = join(root, "claude.cmd");
    writeFileSync(command, `@echo off\r\n"${process.execPath}" "${scriptPath}" %*\r\n`);
    return { root, command };
  }

  const command = join(root, "claude");
  writeFileSync(command, `#!/usr/bin/env node\n${script}`);
  chmodSync(command, 0o755);
  return { root, command };
}

describe("ClaudeCodeDriver event mapping", () => {
  it("marks Windows cmd shims for shell execution", () => {
    const root = mkdtempSync(join(tmpdir(), "oni-claude-shim-"));
    try {
      const command = join(root, "claude.cmd");
      writeFileSync(command, "@echo off\n");

      const resolved = resolveClaudeCodeSpawnCommand(
        "claude",
        { PATH: root, PATHEXT: ".CMD" },
        "win32",
      );

      expect(resolved.command).toBe(command);
      expect(resolved.shell).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("strips claude-code provider prefixes before passing model args", () => {
    const driver = new ClaudeCodeDriver({ cwd: "C:\\tmp\\oni" });
    const args = (driver as unknown as { buildArgs(req: { model: string }): string[] }).buildArgs({
      model: "claude-code/default",
    });
    expect(args).not.toContain("--model");
  });

  it("maps completed assistant messages and internal tool uses", () => {
    expect(
      mapClaudeCodeJsonEvent({
        type: "assistant",
        message: {
          role: "assistant",
          content: [
            { type: "tool_use", name: "Bash", input: { command: "npm test" } },
            { type: "text", text: "done" },
          ],
        },
      }),
    ).toEqual([
      { type: "thinking_delta", text: "[claude:tool_use] Bash command=npm test\n" },
      { type: "text_delta", text: "done" },
    ]);
  });

  it("maps partial stream events to text and thinking deltas", () => {
    expect(
      mapClaudeCodeJsonEvent({
        type: "stream_event",
        event: {
          type: "content_block_start",
          content_block: { type: "tool_use", name: "Read" },
        },
      }),
    ).toEqual([{ type: "thinking_delta", text: "[claude:tool_use] Read\n" }]);

    expect(
      mapClaudeCodeJsonEvent({
        type: "stream_event",
        event: {
          type: "content_block_delta",
          delta: { type: "text_delta", text: "hel" },
        },
      }),
    ).toEqual([{ type: "text_delta", text: "hel" }]);
  });

  it("maps result completion to text and stop events", () => {
    expect(
      mapClaudeCodeJsonEvent({
        type: "result",
        subtype: "success",
        result: "final",
        usage: { input_tokens: 10, output_tokens: 5 },
      }),
    ).toEqual([
      { type: "text_delta", text: "final" },
      {
        type: "stop",
        reason: "end_turn",
        usage: { input_tokens: 10, output_tokens: 5 },
      },
    ]);
  });
});

describe("ClaudeCodeDriver subprocess lifecycle", () => {
  it("streams JSON lines from a subprocess and sends the formatted prompt on stdin", async () => {
    const capturePath = join(tmpdir(), `oni-claude-capture-${Date.now()}.json`);
    const fake = createFakeClaudeCommand(String.raw`
const fs = require("node:fs");
let input = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", chunk => { input += chunk; });
process.stdin.on("end", () => {
  fs.writeFileSync(process.env.ONI_FAKE_CLAUDE_CAPTURE, JSON.stringify({
    argv: process.argv.slice(2),
    cwd: process.cwd(),
    noColor: process.env.NO_COLOR,
    stdin: input,
  }));
  console.log(JSON.stringify({ type: "stream_event", event: { type: "content_block_start", content_block: { type: "tool_use", name: "Read" } } }));
  console.log(JSON.stringify({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "Hel" } } }));
  console.log(JSON.stringify({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "lo" } } }));
  console.log(JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "Hello" }] } }));
  console.log(JSON.stringify({ type: "result", subtype: "success", result: "Hello", usage: { input_tokens: 3, output_tokens: 4 } }));
});
`);

    try {
      const driver = new ClaudeCodeDriver({
        command: fake.command,
        cwd: fake.root,
        extraArgs: ["--fake-flag"],
      });

      const events = await withEnv("ONI_FAKE_CLAUDE_CAPTURE", capturePath, () =>
        collectEvents(driver.stream(baseReq)),
      );

      expect(events).toEqual([
        { type: "thinking_delta", text: "[claude:tool_use] Read\n" },
        { type: "text_delta", text: "Hel" },
        { type: "text_delta", text: "lo" },
        {
          type: "stop",
          reason: "end_turn",
          usage: { input_tokens: 3, output_tokens: 4 },
        },
      ]);

      const captured = JSON.parse(readFileSync(capturePath, "utf8")) as {
        argv: string[];
        cwd: string;
        noColor: string;
        stdin: string;
      };
      expect(captured.cwd).toBe(fake.root);
      expect(captured.noColor).toBe("1");
      expect(captured.argv).toEqual([
        "-p",
        "--output-format",
        "stream-json",
        "--verbose",
        "--include-partial-messages",
        "--model",
        "sonnet",
        "--fake-flag",
      ]);
      expect(captured.stdin).toContain("System instructions:\nsystem prompt");
      expect(captured.stdin).toContain("USER: hello from test");
      expect(captured.stdin).not.toContain("claude-code/sonnet");
    } finally {
      rmSync(fake.root, { recursive: true, force: true });
      rmSync(capturePath, { force: true });
    }
  });

  it("includes stderr detail when the subprocess exits non-zero", async () => {
    const fake = createFakeClaudeCommand(String.raw`
process.stdin.resume();
process.stdin.on("end", () => {
  process.stderr.write("boom from fake claude\n");
  process.exit(7);
});
`);

    try {
      const driver = new ClaudeCodeDriver({ command: fake.command, cwd: fake.root });
      await expect(collectEvents(driver.stream(baseReq))).rejects.toThrow(
        /claude code exited with code 7: boom from fake claude/,
      );
    } finally {
      rmSync(fake.root, { recursive: true, force: true });
    }
  });

  it("kills the subprocess and emits an error stop when the request is aborted", async () => {
    const fake = createFakeClaudeCommand(String.raw`
console.log(JSON.stringify({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "started" } } }));
process.stdin.resume();
setInterval(() => {}, 1000);
`);

    const controller = new AbortController();
    const driver = new ClaudeCodeDriver({ command: fake.command, cwd: fake.root });
    const iterator = driver.stream({ ...baseReq, signal: controller.signal })[Symbol.asyncIterator]();

    try {
      await expect(iterator.next()).resolves.toEqual({
        done: false,
        value: { type: "text_delta", text: "started" },
      });

      controller.abort();

      await expect(iterator.next()).resolves.toEqual({
        done: false,
        value: { type: "stop", reason: "error" },
      });
      await expect(iterator.next()).resolves.toEqual({
        done: true,
        value: undefined,
      });
    } finally {
      controller.abort();
      await iterator.return?.();
      rmSync(fake.root, { recursive: true, force: true });
    }
  });
});