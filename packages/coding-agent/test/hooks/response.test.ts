import { describe, it, expect } from "vitest";
import { parseHookResponse } from "../../src/hooks/response.js";
import type { RunShellCommandResult } from "../../src/hooks/types.js";

/**
 * S06 T4 — Hook response parser unit tests (TDD, written before impl).
 * Covers every branch of the parse table in the spec.
 */

function res(overrides: Partial<RunShellCommandResult> = {}): RunShellCommandResult {
  return { exit_code: 0, stdout: "", stderr: "", ...overrides };
}

describe("parseHookResponse", () => {
  it("exit 2 → block (legacy CC convention)", () => {
    const p = parseHookResponse(res({ exit_code: 2, stderr: "veto" }), "log");
    expect(p.outcome).toBe("block");
    expect(p.exit_code).toBe(2);
    expect(p.reason).toContain("hook_exited_2");
  });

  it("exit 0 + empty stdout → allow", () => {
    const p = parseHookResponse(res({ exit_code: 0, stdout: "" }), "log");
    expect(p.outcome).toBe("allow");
  });

  it("exit 0 + JSON {block: true, reason} → block with parsed reason", () => {
    const p = parseHookResponse(
      res({ exit_code: 0, stdout: '{"block":true,"reason":"custom msg"}' }),
      "log",
    );
    expect(p.outcome).toBe("block");
    expect(p.reason).toBe("custom msg");
  });

  it("exit 0 + JSON {emit: [...]} → allow + emit list", () => {
    const stdout = '{"emit":[{"name":"custom_event","payload":{"foo":1}}]}';
    const p = parseHookResponse(res({ exit_code: 0, stdout }), "log");
    expect(p.outcome).toBe("allow");
    expect(p.emit).toEqual([{ name: "custom_event", payload: { foo: 1 } }]);
  });

  it("exit 0 + JSON {} (empty object) → allow (permissive)", () => {
    const p = parseHookResponse(res({ exit_code: 0, stdout: "{}" }), "log");
    expect(p.outcome).toBe("allow");
  });

  it("exit 0 + non-JSON stdout → allow (stdout treated as info log)", () => {
    const p = parseHookResponse(
      res({ exit_code: 0, stdout: "hook ran fine\n" }),
      "log",
    );
    expect(p.outcome).toBe("allow");
  });

  it("exit 0 + malformed JSON stdout → error (log mode)", () => {
    const p = parseHookResponse(
      res({ exit_code: 0, stdout: "{not valid json" }),
      "log",
    );
    expect(p.outcome).toBe("error");
    expect(p.reason).toMatch(/parse/i);
  });

  it("other exit code + fail_mode: log → error (non-blocking)", () => {
    const p = parseHookResponse(res({ exit_code: 1, stderr: "boom" }), "log");
    expect(p.outcome).toBe("error");
    expect(p.exit_code).toBe(1);
  });

  it("other exit code + fail_mode: block → error outcome (caller escalates)", () => {
    // Parser emits "error"; engine.run translates that to a blocker when
    // failMode === "block". Parser itself stays failMode-agnostic for exit
    // codes (escalation is engine's job).
    const p = parseHookResponse(res({ exit_code: 1, stderr: "boom" }), "block");
    expect(p.outcome).toBe("error");
  });

  it("timed_out → error (log mode)", () => {
    const p = parseHookResponse(
      res({ exit_code: null, timed_out: true, stderr: "" }),
      "log",
    );
    expect(p.outcome).toBe("error");
    expect(p.timed_out).toBe(true);
    expect(p.reason).toMatch(/timed_out/);
  });

  it("timed_out + fail_mode: block → block (timeouts are opt-in escalation)", () => {
    const p = parseHookResponse(
      res({ exit_code: null, timed_out: true }),
      "block",
    );
    expect(p.outcome).toBe("block");
    expect(p.timed_out).toBe(true);
  });
});
