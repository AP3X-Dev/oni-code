import { describe, expect, it, vi } from "vitest";
import { createHooksEngine } from "../../src/hooks/engine.js";
import type { Settings, RunShellCommandResult } from "../../src/types.js";
import { defaultSettings } from "../../src/defaults.js";
import type { RunShellCommandOpts } from "../../src/hooks/types.js";

/**
 * S12a T3s — HooksEngine.fork(). Returns a new engine bound to the same
 * config by default (inherit), or an empty-config engine when
 * `{ inherit: false }` is passed. Config is inherited via the parent's
 * `getSettings` closure so hot-reload still propagates; local hook wiring
 * (emit targets, runShellCommand) is independent.
 */

function settingsWithHook(command: string): Settings {
  const s = defaultSettings();
  s.hooks = {
    events: {
      PreToolUse: [{ command }],
    } as Record<string, unknown> as Settings["hooks"]["events"],
  };
  return s;
}

describe("HooksEngine.fork (S12a T3s)", () => {
  it("fork inherits parent config", () => {
    const parentSettings = settingsWithHook("echo parent");
    const parent = createHooksEngine({
      getSettings: () => parentSettings,
      emit: () => {},
      emitDirect: () => {},
      runShellCommand: async () =>
        ({ exit_code: 0, stdout: "", stderr: "", timed_out: false }) as RunShellCommandResult,
    });
    const child = parent.fork();
    const listed = child.list("PreToolUse" as Parameters<typeof child.list>[0]);
    expect(listed.length).toBe(1);
    expect(listed[0]!.spec.command).toBe("echo parent");
  });

  it("fork with inherit:false returns empty-config engine", () => {
    const parentSettings = settingsWithHook("echo parent");
    const parent = createHooksEngine({
      getSettings: () => parentSettings,
      emit: () => {},
      emitDirect: () => {},
      runShellCommand: async () =>
        ({ exit_code: 0, stdout: "", stderr: "", timed_out: false }) as RunShellCommandResult,
    });
    const child = parent.fork({ inherit: false });
    const listed = child.list("PreToolUse" as Parameters<typeof child.list>[0]);
    expect(listed.length).toBe(0);
  });

  it("fork uses an independent runShellCommand — parent spawn count does not bump when child runs", async () => {
    const settings = settingsWithHook("echo x");
    const parentSpawn = vi.fn(
      async (_c: string, _o: RunShellCommandOpts): Promise<RunShellCommandResult> => ({
        exit_code: 0,
        stdout: "",
        stderr: "",
        timed_out: false,
      }),
    );
    const childSpawn = vi.fn(
      async (_c: string, _o: RunShellCommandOpts): Promise<RunShellCommandResult> => ({
        exit_code: 0,
        stdout: "",
        stderr: "",
        timed_out: false,
      }),
    );
    const parent = createHooksEngine({
      getSettings: () => settings,
      emit: () => {},
      emitDirect: () => {},
      runShellCommand: parentSpawn,
    });
    const child = parent.fork({ runShellCommand: childSpawn });
    await child.run("PreToolUse" as Parameters<typeof child.run>[0], {
      agent_id: "sub-a",
      agent_role: "subagent",
      parent_agent_id: "root",
      cwd: ".",
      tool: "read_file",
      args: {},
    });
    expect(childSpawn).toHaveBeenCalledTimes(1);
    expect(parentSpawn).toHaveBeenCalledTimes(0);
  });
});
