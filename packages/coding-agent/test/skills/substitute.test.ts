import { describe, expect, it } from "vitest";
import { substituteArguments } from "../../src/skills/substitute.js";

describe("substituteArguments — S07", () => {
  it("substitutes a single required argument", () => {
    const out = substituteArguments(
      "Open ${file} for review.",
      [{ name: "file" }],
      { file: "/tmp/x.ts" },
    );
    expect(out.missing_required).toEqual([]);
    expect(out.substituted).toBe("Open /tmp/x.ts for review.");
    expect(out.applied).toEqual({ file: "/tmp/x.ts" });
  });

  it("reports missing required argument (no default)", () => {
    const out = substituteArguments("Work on ${file}.", [{ name: "file" }], {});
    expect(out.missing_required).toEqual(["file"]);
    expect(out.substituted).toBe("Work on ${file}.");
  });

  it("uses default when optional is absent", () => {
    const out = substituteArguments(
      "Mode: ${mode}",
      [{ name: "mode", default: "safe" }],
      {},
    );
    expect(out.missing_required).toEqual([]);
    expect(out.substituted).toBe("Mode: safe");
    expect(out.applied).toEqual({ mode: "safe" });
  });

  it("provided value overrides default", () => {
    const out = substituteArguments(
      "Mode: ${mode}",
      [{ name: "mode", default: "safe" }],
      { mode: "unsafe" },
    );
    expect(out.substituted).toBe("Mode: unsafe");
    expect(out.applied).toEqual({ mode: "unsafe" });
  });

  it("unknown args (not in spec) surface as warnings", () => {
    const out = substituteArguments(
      "Only ${a} used",
      [{ name: "a" }],
      { a: "x", extra: "unused" },
    );
    expect(out.missing_required).toEqual([]);
    expect(out.substituted).toBe("Only x used");
    expect(out.unknown_args).toEqual(["extra"]);
  });

  it("multiple args substituted (replace-all)", () => {
    const out = substituteArguments(
      "${a}-${b}-${a}",
      [{ name: "a" }, { name: "b" }],
      { a: "X", b: "Y" },
    );
    expect(out.substituted).toBe("X-Y-X");
  });

  it("no-spec body passes through with warnings for any provided args", () => {
    const out = substituteArguments("static body", undefined, { foo: "x" });
    expect(out.substituted).toBe("static body");
    expect(out.unknown_args).toEqual(["foo"]);
    expect(out.missing_required).toEqual([]);
  });
});
