import { describe, expect, it } from "vitest";
import { parseSkillFile } from "../../src/skills/frontmatter.js";

describe("parseSkillFile — S07 frontmatter normalization", () => {
  it("parses a minimal valid frontmatter (name + description) and returns body", () => {
    const raw = `---
name: my-skill
description: does a thing
---
body text
`;
    const result = parseSkillFile(raw);
    expect(result.errors).toEqual([]);
    expect(result.frontmatter?.name).toBe("my-skill");
    expect(result.frontmatter?.description).toBe("does a thing");
    expect(result.body_markdown.trim()).toBe("body text");
  });

  it("reports error when name is missing", () => {
    const raw = `---
description: only description
---
body
`;
    const result = parseSkillFile(raw);
    expect(result.frontmatter).toBeUndefined();
    expect(result.errors.some((e) => /name/.test(e))).toBe(true);
  });

  it("reports error when description is missing", () => {
    const raw = `---
name: orphan
---
body
`;
    const result = parseSkillFile(raw);
    expect(result.frontmatter).toBeUndefined();
    expect(result.errors.some((e) => /description/.test(e))).toBe(true);
  });

  it("parses arrays (paths, allowedTools, allowedRoles) and arguments list", () => {
    const raw = `---
name: poly-skill
description: multi-field
paths:
  - "**/*.ts"
  - src/**
allowedTools:
  - read_file
allowedRoles:
  - root
  - subagent
arguments:
  - name: file
    description: path to target
  - name: mode
    default: safe
---
do work with \${file} in \${mode}
`;
    const result = parseSkillFile(raw);
    expect(result.errors).toEqual([]);
    expect(result.frontmatter?.paths).toEqual(["**/*.ts", "src/**"]);
    expect(result.frontmatter?.allowedTools).toEqual(["read_file"]);
    expect(result.frontmatter?.allowedRoles).toEqual(["root", "subagent"]);
    expect(result.frontmatter?.arguments).toHaveLength(2);
    expect(result.frontmatter?.arguments?.[0]?.name).toBe("file");
    expect(result.frontmatter?.arguments?.[1]?.default).toBe("safe");
  });

  it("parses nested hooks map + swarmTopology (reserved-for-S13)", () => {
    const raw = `---
name: hooky
description: installs hooks
hooks:
  PreToolUse:
    - command: echo pre
swarmTopology:
  topology: fan_out
  tasks: 3
---
body
`;
    const result = parseSkillFile(raw);
    expect(result.errors).toEqual([]);
    expect(result.frontmatter?.hooks?.PreToolUse?.[0]?.command).toBe("echo pre");
    expect(result.frontmatter?.swarmTopology?.topology).toBe("fan_out");
    expect(result.frontmatter?.swarmTopology?.tasks).toBe(3);
  });

  it("handles Windows CRLF line endings", () => {
    const raw = "---\r\nname: crlf-skill\r\ndescription: works on Windows\r\n---\r\nhello\r\n";
    const result = parseSkillFile(raw);
    expect(result.errors).toEqual([]);
    expect(result.frontmatter?.name).toBe("crlf-skill");
    expect(result.body_markdown.trim()).toBe("hello");
  });

  it("malformed YAML reports an error gracefully", () => {
    const raw = `---
name: [unterminated
description: broken
---
body
`;
    const result = parseSkillFile(raw);
    expect(result.frontmatter).toBeUndefined();
    expect(result.errors.length).toBeGreaterThan(0);
  });
});
