import { describe, expect, it } from "vitest";
import { globMatch, matchesRule, extractPathArg } from "../../src/permissions/rules.js";
import type { Rule, EvaluationContext } from "../../src/types.js";

function ctx(over: Partial<EvaluationContext> = {}): EvaluationContext {
  return {
    agent_id: "a1",
    agent_role: "root",
    parent_agent_id: null,
    cwd: "/proj",
    tool: "read_file",
    args: {},
    ...over,
  };
}

function rule(over: Partial<Rule> = {}): Rule {
  return {
    id: over.id ?? "r1",
    effect: over.effect ?? "allow",
    source: over.source ?? "project",
    ...over,
  } as Rule;
}

describe("S05 — globMatch", () => {
  it("exact match", () => {
    expect(globMatch("read_file", "read_file")).toBe(true);
    expect(globMatch("read_file", "write_file")).toBe(false);
  });

  it("* matches a single segment", () => {
    expect(globMatch("edit_*", "edit_file")).toBe(true);
    expect(globMatch("edit_*", "edit")).toBe(false);
    // `*` should not cross path separators
    expect(globMatch("/a/*/c", "/a/b/c")).toBe(true);
    expect(globMatch("/a/*/c", "/a/b/d/c")).toBe(false);
  });

  it("** crosses separators", () => {
    expect(globMatch("**/.ssh/**", "/home/user/.ssh/id_rsa")).toBe(true);
    expect(globMatch("**/.env*", "/proj/.env.local")).toBe(true);
    expect(globMatch("**/.env*", "/proj/src/.env")).toBe(true);
    expect(globMatch("**/.env*", "/proj/src/env.js")).toBe(false);
  });

  it("? matches a single non-separator char", () => {
    expect(globMatch("a?c", "abc")).toBe(true);
    expect(globMatch("a?c", "ac")).toBe(false);
    expect(globMatch("a?c", "a/c")).toBe(false);
  });

  it("key / pem / pfx / p12 suffixes", () => {
    expect(globMatch("**/*.key", "/home/me/x.key")).toBe(true);
    expect(globMatch("**/*.pem", "/etc/ssl/x.pem")).toBe(true);
    expect(globMatch("**/*.pfx", "C:/certs/x.pfx")).toBe(true);
    expect(globMatch("**/*.p12", "/x/y/z.p12")).toBe(true);
    expect(globMatch("**/*.key", "/x/key.txt")).toBe(false);
  });
});

describe("S05 — extractPathArg", () => {
  it("pulls from path / file_path / file / target", () => {
    expect(extractPathArg({ path: "/a" })).toBe("/a");
    expect(extractPathArg({ file_path: "/b" })).toBe("/b");
    expect(extractPathArg({ file: "/c" })).toBe("/c");
    expect(extractPathArg({ target: "/d" })).toBe("/d");
    expect(extractPathArg({ other: "/z" })).toBeUndefined();
    expect(extractPathArg(null)).toBeUndefined();
    expect(extractPathArg("str")).toBeUndefined();
  });
});

describe("S05 — matchesRule", () => {
  it("empty rule matches everything", () => {
    expect(matchesRule(rule(), ctx())).toBe(true);
  });

  it("tool glob filter", () => {
    const r = rule({ tool: "edit_*" });
    expect(matchesRule(r, ctx({ tool: "edit_file" }))).toBe(true);
    expect(matchesRule(r, ctx({ tool: "read_file" }))).toBe(false);
  });

  it("tool list (OR)", () => {
    const r = rule({ tool: ["read_file", "grep_files"] });
    expect(matchesRule(r, ctx({ tool: "read_file" }))).toBe(true);
    expect(matchesRule(r, ctx({ tool: "grep_files" }))).toBe(true);
    expect(matchesRule(r, ctx({ tool: "write_file" }))).toBe(false);
  });

  it("path glob filter", () => {
    const r = rule({ path: "**/.ssh/**" });
    expect(matchesRule(r, ctx({ tool: "read_file", args: { path: "/home/u/.ssh/id_rsa" } }))).toBe(true);
    expect(matchesRule(r, ctx({ tool: "read_file", args: { path: "/home/u/README.md" } }))).toBe(false);
    // When rule has path filter but args carry no recognizable path, rule does not match.
    expect(matchesRule(r, ctx({ tool: "read_file", args: {} }))).toBe(false);
  });

  it("args_match regex filter (all must match)", () => {
    const r = rule({ tool: "bash", args_match: { command: "^npm install" } });
    expect(matchesRule(r, ctx({ tool: "bash", args: { command: "npm install foo" } }))).toBe(true);
    expect(matchesRule(r, ctx({ tool: "bash", args: { command: "npm test" } }))).toBe(false);
    // Missing key is a non-match.
    expect(matchesRule(r, ctx({ tool: "bash", args: {} }))).toBe(false);
  });

  it("roles filter", () => {
    const r = rule({ roles: ["subagent"] });
    expect(matchesRule(r, ctx({ agent_role: "subagent" }))).toBe(true);
    expect(matchesRule(r, ctx({ agent_role: "root" }))).toBe(false);
  });

  it("combined tool+path+args_match+roles all required", () => {
    const r = rule({
      tool: "bash",
      args_match: { command: "push" },
      roles: ["root"],
    });
    expect(
      matchesRule(r, ctx({ tool: "bash", agent_role: "root", args: { command: "git push" } })),
    ).toBe(true);
    expect(
      matchesRule(r, ctx({ tool: "bash", agent_role: "subagent", args: { command: "git push" } })),
    ).toBe(false);
    expect(
      matchesRule(r, ctx({ tool: "bash", agent_role: "root", args: { command: "git pull" } })),
    ).toBe(false);
  });
});
