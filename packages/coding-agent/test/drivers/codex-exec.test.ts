import { chmodSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { CodexExecDriver, mapCodexExecJsonEvent, resolveCodexSpawnCommand } from "../../src/drivers/codex-exec.js";
import type { DriverEvent, DriverRequest } from "../../src/llm-driver.js";

const baseReq: DriverRequest = {
  system: "system prompt",
  messages: [{ role: "user", content: "hello from test" }],
  tools: [],
  model: "codex/gpt-5-test",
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

function createFakeCodexCommand(script: string): { root: string; command: string } {
  const root = mkdtempSync(join(tmpdir(), "oni-codex-live-"));
  if (process.platform === "win32") {
    const bin = join(root, "node_modules", "@openai", "codex", "bin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(root, "codex.cmd"), "@echo off\r\n");
    writeFileSync(join(bin, "codex.js"), script);
    return { root, command: join(root, "codex.cmd") };
  }

  const command = join(root, "codex");
  writeFileSync(command, `#!/usr/bin/env node\n${script}`);
  chmodSync(command, 0o755);
  return { root, command };
}

describe("CodexExecDriver event mapping", () => {
  it("resolves the Windows npm Codex shim to the JavaScript entrypoint", () => {
    const root = mkdtempSync(join(tmpdir(), "oni-codex-shim-"));
    try {
      const bin = join(root, "node_modules", "@openai", "codex", "bin");
      mkdirSync(bin, { recursive: true });
      writeFileSync(join(root, "codex.cmd"), "@echo off\n");
      writeFileSync(join(bin, "codex.js"), "#!/usr/bin/env node\n");

      const resolved = resolveCodexSpawnCommand(
        "codex",
        { PATH: root, PATHEXT: ".COM;.EXE;.BAT;.CMD" },
        "win32",
      );

      expect(resolved.command).toMatch(/node(\.exe)?$/i);
      expect(resolved.argsPrefix).toEqual([join(bin, "codex.js")]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("strips codex provider prefixes before passing model args to codex exec", () => {
    const driver = new CodexExecDriver({ cwd: "C:\\tmp\\oni" });
    const args = (driver as unknown as { buildArgs(req: { model: string }): string[] }).buildArgs({
      model: "codex/default",
    });
    expect(args).not.toContain("--model");
  });

  it("maps completed agent messages to text deltas", () => {
    expect(
      mapCodexExecJsonEvent({
        type: "item.completed",
        item: { id: "item_1", type: "agent_message", text: "done" },
      }),
    ).toEqual([{ type: "text_delta", text: "done" }]);
  });

  it("maps command and file items to thinking deltas", () => {
    expect(
      mapCodexExecJsonEvent({
        type: "item.started",
        item: { id: "item_1", type: "command_execution", command: "npm test" },
      }),
    ).toEqual([{ type: "thinking_delta", text: "[codex:started] npm test\n" }]);

    expect(
      mapCodexExecJsonEvent({
        type: "item.completed",
        item: {
          id: "item_2",
          type: "file_change",
          changes: [{ path: "src/app.ts", kind: "update" }],
        },
      }),
    ).toEqual([{ type: "thinking_delta", text: "[codex:completed] update:src/app.ts\n" }]);
  });

  it("maps turn completion to a stop event with usage", () => {
    expect(
      mapCodexExecJsonEvent({
        type: "turn.completed",
        usage: { input_tokens: 10, output_tokens: 5 },
      }),
    ).toEqual([
      {
        type: "stop",
        reason: "end_turn",
        usage: { input_tokens: 10, output_tokens: 5 },
      },
    ]);
  });
});

describe("CodexExecDriver subprocess lifecycle", () => {
  it("streams JSON lines from a subprocess and sends the formatted prompt on stdin", async () => {
    const capturePath = join(tmpdir(), `oni-codex-capture-${Date.now()}.json`);
    const fake = createFakeCodexCommand(String.raw`
const fs = require("node:fs");
let input = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", chunk => { input += chunk; });
process.stdin.on("end", () => {
  fs.writeFileSync(process.env.ONI_FAKE_CODEX_CAPTURE, JSON.stringify({
    argv: process.argv.slice(2),
    cwd: process.cwd(),
    noColor: process.env.NO_COLOR,
    stdin: input,
  }));
  console.log(JSON.stringify({ type: "item.started", item: { type: "reasoning", text: "thinking" } }));
  console.log("raw status");
  console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "done" } }));
  console.log(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 3, output_tokens: 4 } }));
});
`);

    try {
      const driver = new CodexExecDriver({
        command: fake.command,
        cwd: fake.root,
        sandbox: "workspace-write",
        extraArgs: ["--fake-flag"],
      });

      const events = await withEnv("ONI_FAKE_CODEX_CAPTURE", capturePath, () =>
        collectEvents(driver.stream(baseReq)),
      );

      expect(events).toEqual([
        { type: "thinking_delta", text: "thinking\n" },
        { type: "thinking_delta", text: "raw status\n" },
        { type: "text_delta", text: "done" },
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
        "exec",
        "--json",
        "--color",
        "never",
        "--skip-git-repo-check",
        "--sandbox",
        "workspace-write",
        "--cd",
        fake.root,
        "--fake-flag",
        "--model",
        "gpt-5-test",
        "-",
      ]);
      expect(captured.stdin).toContain("System instructions:\nsystem prompt");
      expect(captured.stdin).toContain("USER: hello from test");
      expect(captured.stdin).not.toContain("codex/gpt-5-test");
    } finally {
      rmSync(fake.root, { recursive: true, force: true });
      rmSync(capturePath, { force: true });
    }
  });

  it("includes stderr detail when the subprocess exits non-zero", async () => {
    const fake = createFakeCodexCommand(String.raw`
process.stdin.resume();
process.stdin.on("end", () => {
  process.stderr.write("boom from fake codex\n");
  process.exit(7);
});
`);

    try {
      const driver = new CodexExecDriver({ command: fake.command, cwd: fake.root });
      await expect(collectEvents(driver.stream(baseReq))).rejects.toThrow(
        /codex exec exited with code 7: boom from fake codex/,
      );
    } finally {
      rmSync(fake.root, { recursive: true, force: true });
    }
  });

  it("kills the subprocess and emits an error stop when the request is aborted", async () => {
    const fake = createFakeCodexCommand(String.raw`
console.log(JSON.stringify({ type: "item.started", item: { type: "reasoning", text: "started" } }));
process.stdin.resume();
setInterval(() => {}, 1000);
`);

    const controller = new AbortController();
    const driver = new CodexExecDriver({ command: fake.command, cwd: fake.root });
    const iterator = driver.stream({ ...baseReq, signal: controller.signal })[Symbol.asyncIterator]();

    try {
      await expect(iterator.next()).resolves.toEqual({
        done: false,
        value: { type: "thinking_delta", text: "started\n" },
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
