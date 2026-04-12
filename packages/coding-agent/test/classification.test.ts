import { describe, expect, it } from "vitest";
import type { CoreToolResult } from "../src/tool-host.js";
import { normalizeClass, classifyException } from "../src/tool-classification.js";

describe("tool classification helpers", () => {
  it('defaults to "ok" when the result is success and no class is set', () => {
    const result: CoreToolResult = {
      tool_name: "edit_file",
      success: true,
      output: "{}",
    };
    expect(normalizeClass(result)).toBe("ok");
  });

  it('defaults to "recoverable" when the result is !success and no class is set', () => {
    const result: CoreToolResult = {
      tool_name: "bash",
      success: false,
      output: "",
      error: "some transient-ish error",
    };
    expect(normalizeClass(result)).toBe("recoverable");
  });

  it("preserves an explicit class on the handler result", () => {
    const transient: CoreToolResult = {
      tool_name: "read_file",
      success: false,
      output: "",
      error: "ECONNRESET",
      class: "transient",
    };
    expect(normalizeClass(transient)).toBe("transient");

    const explicitOk: CoreToolResult = {
      tool_name: "read_file",
      success: true,
      output: "data",
      class: "ok",
    };
    expect(normalizeClass(explicitOk)).toBe("ok");

    const unrec: CoreToolResult = {
      tool_name: "edit_file",
      success: false,
      output: "",
      error: "disk full",
      class: "unrecoverable",
    };
    expect(normalizeClass(unrec)).toBe("unrecoverable");
  });

  it('classifyException returns "unrecoverable" when message matches a pattern', () => {
    const patterns = ["^EACCES:.*directory", "^spawn ENOENT"];
    const err = new Error("EACCES: permission denied, open directory '/root'");
    expect(classifyException(err, patterns)).toBe("unrecoverable");

    const err2 = new Error("spawn ENOENT missing binary");
    expect(classifyException(err2, patterns)).toBe("unrecoverable");
  });

  it('classifyException returns "recoverable" when no pattern matches', () => {
    const patterns = ["^EACCES:.*directory", "^spawn ENOENT"];
    const err = new Error("random failure, model can decide");
    expect(classifyException(err, patterns)).toBe("recoverable");
  });
});
