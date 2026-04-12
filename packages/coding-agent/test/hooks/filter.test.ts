import { describe, it, expect } from "vitest";
import { filterHooksForContext, type FilterContext } from "../../src/hooks/filter.js";
import type { HookSpec } from "../../src/hooks/types.js";

/**
 * S06 T2 — Filter unit tests (TDD, written before impl).
 * Covers onlyOnRoles, tool matcher, path matcher, composition, and the
 * "non-tool event skips tool/path matchers" invariant.
 */

const spec = (extras: Partial<HookSpec> = {}): HookSpec => ({
  command: "echo hi",
  ...extras,
});

describe("filterHooksForContext", () => {
  it("returns all specs when nothing is configured", () => {
    const specs = [spec(), spec({ command: "other" })];
    const ctx: FilterContext = { agent_role: "root" };
    expect(filterHooksForContext(specs, ctx)).toHaveLength(2);
  });

  it("onlyOnRoles drops specs whose role does not include ctx.agent_role", () => {
    const specs = [
      spec({ name: "root-only", onlyOnRoles: ["root"] }),
      spec({ name: "sub-only", onlyOnRoles: ["subagent"] }),
      spec({ name: "none-specified" }),
    ];
    const out = filterHooksForContext(specs, { agent_role: "subagent" });
    expect(out.map((s) => s.name)).toEqual(["sub-only", "none-specified"]);
  });

  it("matcher.tool glob filters tool events", () => {
    const specs = [
      spec({ name: "bash-only", matcher: { tool: "bash" } }),
      spec({ name: "all-reads", matcher: { tool: "read_*" } }),
    ];
    const out = filterHooksForContext(specs, { agent_role: "root", tool: "bash" });
    expect(out.map((s) => s.name)).toEqual(["bash-only"]);
  });

  it("matcher.path glob filters tool events with a path arg", () => {
    const specs = [
      spec({ name: "env", matcher: { path: "**/.env" } }),
      spec({ name: "ts", matcher: { path: "**/*.ts" } }),
    ];
    const out = filterHooksForContext(specs, {
      agent_role: "root",
      tool: "edit_file",
      path: "/project/src/app.ts",
    });
    expect(out.map((s) => s.name)).toEqual(["ts"]);
  });

  it("composite — role + tool + path all must match", () => {
    const specs = [
      spec({
        name: "strict",
        onlyOnRoles: ["root"],
        matcher: { tool: "bash", path: "**/*.sh" },
      }),
    ];
    const passes = filterHooksForContext(specs, {
      agent_role: "root",
      tool: "bash",
      path: "/a/b/run.sh",
    });
    expect(passes).toHaveLength(1);
    const wrongRole = filterHooksForContext(specs, {
      agent_role: "subagent",
      tool: "bash",
      path: "/a/b/run.sh",
    });
    expect(wrongRole).toHaveLength(0);
    const wrongTool = filterHooksForContext(specs, {
      agent_role: "root",
      tool: "read_file",
      path: "/a/b/run.sh",
    });
    expect(wrongTool).toHaveLength(0);
    const wrongPath = filterHooksForContext(specs, {
      agent_role: "root",
      tool: "bash",
      path: "/a/b/run.py",
    });
    expect(wrongPath).toHaveLength(0);
  });

  it("non-tool events skip tool/path matchers but honor onlyOnRoles", () => {
    const specs = [
      spec({ name: "tool-match", matcher: { tool: "bash" } }),
      spec({ name: "role-only", onlyOnRoles: ["subagent"] }),
      spec({ name: "free" }),
    ];
    // UserPromptSubmit dispatches without tool/path in context.
    const out = filterHooksForContext(specs, { agent_role: "root" });
    expect(out.map((s) => s.name)).toEqual(["tool-match", "free"]);
  });

  it("matcher.tool array — any match passes", () => {
    const specs = [
      spec({ name: "multi", matcher: { tool: ["bash", "write_file"] } }),
    ];
    expect(
      filterHooksForContext(specs, { agent_role: "root", tool: "write_file" }),
    ).toHaveLength(1);
    expect(
      filterHooksForContext(specs, { agent_role: "root", tool: "read_file" }),
    ).toHaveLength(0);
  });
});
