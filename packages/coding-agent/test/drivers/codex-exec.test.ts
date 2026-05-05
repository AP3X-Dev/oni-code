import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { CodexExecDriver, mapCodexExecJsonEvent, resolveCodexSpawnCommand } from "../../src/drivers/codex-exec.js";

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
