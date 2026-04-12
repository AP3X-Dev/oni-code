import { describe, it, expect, vi } from "vitest";
import { createHooksEngine } from "../../src/hooks/engine.js";
import type { HookPayload, RunShellCommandResult } from "../../src/hooks/types.js";
import type { Settings } from "../../src/types.js";
import { defaultSettings } from "../../src/defaults.js";

/**
 * S06 T6 — Hooks engine unit tests (TDD, written before impl).
 * Exercises the closure factory's dispatch loop: list enumeration, sequential
 * execution, first-blocker-breaks, error escalation via fail_mode:"block",
 * emit-side-effect propagation through emitDirect, and ONI_* env injection.
 */

function basePayload(overrides: Partial<HookPayload> = {}): HookPayload {
  return {
    event: "PreToolUse",
    agent_id: "agent-1",
    agent_role: "root",
    parent_agent_id: null,
    session_id: "session-1",
    turn_index: 0,
    cwd: "/tmp",
    timestamp: 0,
    ...overrides,
  };
}

type Invocation = {
  cmd: string;
  stdin: string;
  env: Record<string, string>;
  timeout_ms: number;
  cwd: string;
};

function makeRunShell(
  handler: (inv: Invocation) => RunShellCommandResult | Promise<RunShellCommandResult>,
): {
  run: (
    cmd: string,
    opts: {
      cwd: string;
      env: Record<string, string>;
      stdin: string;
      timeout_ms: number;
      signal?: AbortSignal;
    },
  ) => Promise<RunShellCommandResult>;
  invocations: Invocation[];
} {
  const invocations: Invocation[] = [];
  return {
    invocations,
    run: async (cmd, opts) => {
      const inv: Invocation = {
        cmd,
        stdin: opts.stdin,
        env: opts.env,
        timeout_ms: opts.timeout_ms,
        cwd: opts.cwd,
      };
      invocations.push(inv);
      return handler(inv);
    },
  };
}

function settingsWithHooks(
  events: NonNullable<Settings["hooks"]>["events"],
  overrides: Partial<Settings["hooks"]> = {},
): Settings {
  const s = defaultSettings();
  s.hooks = {
    default_timeout_ms: s.hooks.default_timeout_ms,
    fail_mode: s.hooks.fail_mode,
    events,
    ...overrides,
  };
  return s;
}

describe("createHooksEngine", () => {
  it("empty event list → allowed true, no dispatch", async () => {
    const { run, invocations } = makeRunShell(() => ({
      exit_code: 0,
      stdout: "",
      stderr: "",
    }));
    const engine = createHooksEngine({
      getSettings: () => settingsWithHooks({}),
      emit: () => {},
      emitDirect: () => {},
      runShellCommand: run,
    });
    const out = await engine.run("PreToolUse", basePayload());
    expect(out.allowed).toBe(true);
    expect(out.blockers).toEqual([]);
    expect(invocations).toHaveLength(0);
  });

  it("list(event) returns flattened specs for that event", () => {
    const engine = createHooksEngine({
      getSettings: () =>
        settingsWithHooks({
          PreToolUse: [
            { name: "a", command: "echo a" },
            { command: "echo b" },
          ],
          PostToolUse: [{ name: "c", command: "echo c" }],
        }),
      emit: () => {},
      emitDirect: () => {},
      runShellCommand: makeRunShell(() => ({ exit_code: 0, stdout: "", stderr: "" })).run,
    });
    const pre = engine.list("PreToolUse");
    expect(pre).toHaveLength(2);
    expect(pre[0]!.name).toBe("a");
    // Second spec without `name` — engine derives one from the command.
    expect(pre[1]!.name).toBeTruthy();
    const all = engine.list();
    expect(all.map((e) => e.event).sort()).toEqual(["PostToolUse", "PreToolUse", "PreToolUse"]);
  });

  it("dispatch executes hooks sequentially in declared order", async () => {
    const order: string[] = [];
    const { run } = makeRunShell((inv) => {
      order.push(inv.cmd);
      return { exit_code: 0, stdout: "", stderr: "" };
    });
    const engine = createHooksEngine({
      getSettings: () =>
        settingsWithHooks({
          PreToolUse: [
            { name: "first", command: "CMD_FIRST" },
            { name: "second", command: "CMD_SECOND" },
          ],
        }),
      emit: () => {},
      emitDirect: () => {},
      runShellCommand: run,
    });
    const out = await engine.run("PreToolUse", basePayload());
    expect(out.allowed).toBe(true);
    expect(order).toEqual(["CMD_FIRST", "CMD_SECOND"]);
  });

  it("first blocker stops remaining hooks", async () => {
    const seen: string[] = [];
    const { run } = makeRunShell((inv) => {
      seen.push(inv.cmd);
      return { exit_code: inv.cmd === "BLOCK" ? 2 : 0, stdout: "", stderr: "" };
    });
    const engine = createHooksEngine({
      getSettings: () =>
        settingsWithHooks({
          PreToolUse: [
            { name: "ok", command: "OK" },
            { name: "block", command: "BLOCK" },
            { name: "never", command: "NEVER" },
          ],
        }),
      emit: () => {},
      emitDirect: () => {},
      runShellCommand: run,
    });
    const out = await engine.run("PreToolUse", basePayload());
    expect(out.allowed).toBe(false);
    expect(out.blockers).toHaveLength(1);
    expect(out.blockers[0]!.name).toBe("block");
    expect(seen).toEqual(["OK", "BLOCK"]);
  });

  it("fail_mode: 'block' escalates errored hook to blocker and breaks", async () => {
    const { run } = makeRunShell((inv) => {
      if (inv.cmd === "ERR") return { exit_code: 1, stdout: "", stderr: "bad" };
      return { exit_code: 0, stdout: "", stderr: "" };
    });
    const engine = createHooksEngine({
      getSettings: () =>
        settingsWithHooks(
          {
            PreToolUse: [
              { name: "err", command: "ERR" },
              { name: "never", command: "NEVER" },
            ],
          },
          { fail_mode: "block" },
        ),
      emit: () => {},
      emitDirect: () => {},
      runShellCommand: run,
    });
    const out = await engine.run("PreToolUse", basePayload());
    expect(out.allowed).toBe(false);
    expect(out.blockers).toHaveLength(1);
    expect(out.blockers[0]!.name).toBe("err");
  });

  it("fail_mode: 'log' records errors but continues", async () => {
    const seen: string[] = [];
    const { run } = makeRunShell((inv) => {
      seen.push(inv.cmd);
      if (inv.cmd === "ERR") return { exit_code: 1, stdout: "", stderr: "" };
      return { exit_code: 0, stdout: "", stderr: "" };
    });
    const engine = createHooksEngine({
      getSettings: () =>
        settingsWithHooks({
          PreToolUse: [
            { name: "err", command: "ERR" },
            { name: "after", command: "AFTER" },
          ],
        }),
      emit: () => {},
      emitDirect: () => {},
      runShellCommand: run,
    });
    const out = await engine.run("PreToolUse", basePayload());
    expect(out.allowed).toBe(true);
    expect(out.errors).toHaveLength(1);
    expect(seen).toEqual(["ERR", "AFTER"]);
  });

  it("stdout emit list fires named events via emitDirect", async () => {
    const directEvents: Array<{ name: string; payload: Record<string, unknown> }> = [];
    const stdout = JSON.stringify({
      emit: [
        { name: "custom_one", payload: { x: 1 } },
        { name: "custom_two", payload: { y: "z" } },
      ],
    });
    const { run } = makeRunShell(() => ({ exit_code: 0, stdout, stderr: "" }));
    const engine = createHooksEngine({
      getSettings: () =>
        settingsWithHooks({
          PreToolUse: [{ name: "h", command: "EMIT" }],
        }),
      emit: () => {},
      emitDirect: (name, payload) => directEvents.push({ name, payload }),
      runShellCommand: run,
    });
    const out = await engine.run("PreToolUse", basePayload());
    expect(out.allowed).toBe(true);
    // Emitted events surface in the dispatch result too.
    expect(out.emitted.map((e) => e.name)).toEqual(["custom_one", "custom_two"]);
    // And they reached the emitDirect channel.
    const customNames = directEvents
      .map((e) => e.name)
      .filter((n) => n === "custom_one" || n === "custom_two");
    expect(customNames).toEqual(["custom_one", "custom_two"]);
  });

  it("ONI_* env vars are passed to the subprocess", async () => {
    const { run, invocations } = makeRunShell(() => ({
      exit_code: 0,
      stdout: "",
      stderr: "",
    }));
    const engine = createHooksEngine({
      getSettings: () =>
        settingsWithHooks({
          PreToolUse: [{ name: "h", command: "ENV", env: { FOO: "bar" } }],
        }),
      emit: () => {},
      emitDirect: () => {},
      runShellCommand: run,
    });
    await engine.run(
      "PreToolUse",
      basePayload({ agent_id: "A1", agent_role: "subagent" }),
    );
    const inv = invocations[0]!;
    expect(inv.env.ONI_HOOK_EVENT).toBe("PreToolUse");
    expect(inv.env.ONI_AGENT_ID).toBe("A1");
    expect(inv.env.ONI_AGENT_ROLE).toBe("subagent");
    // spec.env values land as well.
    expect(inv.env.FOO).toBe("bar");
    // stdin is JSON payload.
    const parsed = JSON.parse(inv.stdin) as HookPayload;
    expect(parsed.event).toBe("PreToolUse");
    expect(parsed.agent_id).toBe("A1");
  });

  it("spec.timeout_ms wins over settings default", async () => {
    const { run, invocations } = makeRunShell(() => ({
      exit_code: 0,
      stdout: "",
      stderr: "",
    }));
    const engine = createHooksEngine({
      getSettings: () =>
        settingsWithHooks(
          {
            PreToolUse: [{ name: "h", command: "T", timeout_ms: 500 }],
          },
          { default_timeout_ms: 123_456 },
        ),
      emit: () => {},
      emitDirect: () => {},
      runShellCommand: run,
    });
    await engine.run("PreToolUse", basePayload());
    expect(invocations[0]!.timeout_ms).toBe(500);
  });

  it("matcher + onlyOnRoles filter before spawn", async () => {
    const { run, invocations } = makeRunShell(() => ({
      exit_code: 0,
      stdout: "",
      stderr: "",
    }));
    const engine = createHooksEngine({
      getSettings: () =>
        settingsWithHooks({
          PreToolUse: [
            { name: "root-only", command: "R", onlyOnRoles: ["root"] },
            { name: "bash-only", command: "B", matcher: { tool: "bash" } },
          ],
        }),
      emit: () => {},
      emitDirect: () => {},
      runShellCommand: run,
    });
    // Subagent context calling read_file → neither hook matches.
    await engine.run(
      "PreToolUse",
      basePayload({ agent_role: "subagent", tool: "read_file" }),
    );
    expect(invocations).toHaveLength(0);
  });
});
