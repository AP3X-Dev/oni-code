import { describe, expect, it } from "vitest";
import { parseArgs } from "../src/cli-args.js";

describe("parseArgs — flag coverage (PRP §9)", () => {
  it("--help / -h", () => {
    expect(parseArgs(["--help"]).help).toBe(true);
    expect(parseArgs(["-h"]).help).toBe(true);
  });

  it("--version / -v", () => {
    expect(parseArgs(["--version"]).version).toBe(true);
    expect(parseArgs(["-v"]).version).toBe(true);
  });

  it("--mode rpc/json/text", () => {
    expect(parseArgs(["--mode", "rpc"]).mode).toBe("rpc");
    const j = parseArgs(["--mode", "json"]);
    expect(j.mode).toBe("print");
    expect(j.printFormat).toBe("json");
    const t = parseArgs(["--mode", "text"]);
    expect(t.mode).toBe("print");
    expect(t.printFormat).toBe("text");
  });

  it("--mode accepts =value form", () => {
    expect(parseArgs(["--mode=rpc"]).mode).toBe("rpc");
  });

  it("--mode rejects bad value", () => {
    const r = parseArgs(["--mode", "bogus"]);
    expect(r.errors.length).toBeGreaterThan(0);
  });

  it("--print / -p", () => {
    expect(parseArgs(["--print"]).print).toBe(true);
    expect(parseArgs(["-p"]).print).toBe(true);
  });

  it("--continue / -c / --resume / -r", () => {
    expect(parseArgs(["--continue"]).continueSession).toBe(true);
    expect(parseArgs(["-c"]).continueSession).toBe(true);
    expect(parseArgs(["--resume"]).continueSession).toBe(true);
    expect(parseArgs(["-r"]).continueSession).toBe(true);
  });

  it("--session + --fork", () => {
    expect(parseArgs(["--session", "abc123"]).session).toBe("abc123");
    expect(parseArgs(["--fork", "abc123"]).fork).toBe("abc123");
  });

  it("--no-session + --session-dir", () => {
    const r = parseArgs(["--no-session", "--session-dir", "/tmp/s"]);
    expect(r.noSession).toBe(true);
    expect(r.sessionDir).toBe("/tmp/s");
  });

  it("--provider / --model / --api-key", () => {
    const r = parseArgs(["--provider", "openai", "--model", "gpt-4o", "--api-key", "sk-x"]);
    expect(r.provider).toBe("openai");
    expect(r.model).toBe("gpt-4o");
    expect(r.apiKey).toBe("sk-x");
  });

  it("--thinking validates level", () => {
    const ok = parseArgs(["--thinking", "high"]);
    expect(ok.thinking).toBe("high");
    expect(ok.errors).toEqual([]);
    const bad = parseArgs(["--thinking", "extreme"]);
    expect(bad.errors.length).toBe(1);
  });

  it("--system-prompt + --append-system-prompt", () => {
    const r = parseArgs(["--system-prompt", "you are X", "--append-system-prompt", "also Y"]);
    expect(r.systemPrompt).toBe("you are X");
    expect(r.appendSystemPrompt).toBe("also Y");
  });

  it("--tools csv + --no-tools", () => {
    const r = parseArgs(["--tools", "read,write, bash"]);
    expect(r.tools).toEqual(["read", "write", "bash"]);
    expect(parseArgs(["--no-tools"]).noTools).toBe(true);
  });

  it("--models csv for cycling", () => {
    const r = parseArgs(["--models", "anthropic/*,sonnet"]);
    expect(r.models).toEqual(["anthropic/*", "sonnet"]);
  });

  it("--extension / -e is repeatable", () => {
    const r = parseArgs(["-e", "./a.ts", "--extension", "./b.ts", "-e", "./c.ts"]);
    expect(r.extensions).toEqual(["./a.ts", "./b.ts", "./c.ts"]);
  });

  it("--no-extensions / -ne", () => {
    expect(parseArgs(["--no-extensions"]).noExtensions).toBe(true);
    expect(parseArgs(["-ne"]).noExtensions).toBe(true);
  });

  it("--skill repeatable + --no-skills / -ns", () => {
    const r = parseArgs(["--skill", "foo", "--skill", "bar"]);
    expect(r.skills).toEqual(["foo", "bar"]);
    expect(parseArgs(["--no-skills"]).noSkills).toBe(true);
    expect(parseArgs(["-ns"]).noSkills).toBe(true);
  });

  it("--prompt-template repeatable + --no-prompt-templates / -np", () => {
    const r = parseArgs(["--prompt-template", "x", "--prompt-template", "y"]);
    expect(r.promptTemplates).toEqual(["x", "y"]);
    expect(parseArgs(["--no-prompt-templates"]).noPromptTemplates).toBe(true);
    expect(parseArgs(["-np"]).noPromptTemplates).toBe(true);
  });

  it("--theme + --no-themes", () => {
    expect(parseArgs(["--theme", "solarized"]).theme).toBe("solarized");
    expect(parseArgs(["--no-themes"]).noThemes).toBe(true);
  });

  it("--export warns as deferred", () => {
    const r = parseArgs(["--export", "out.html"]);
    expect(r.exportPath).toBe("out.html");
    expect(r.warnings.length).toBe(1);
  });

  it("--list-models with and without pattern", () => {
    const nop = parseArgs(["--list-models"]);
    expect(nop.listModels).toBe(true);
    expect(nop.listModelsPattern).toBeUndefined();
    const pat = parseArgs(["--list-models", "sonnet"]);
    expect(pat.listModels).toBe(true);
    expect(pat.listModelsPattern).toBe("sonnet");
  });

  it("--list-models does not swallow the next flag as pattern", () => {
    const r = parseArgs(["--list-models", "--verbose"]);
    expect(r.listModels).toBe(true);
    expect(r.listModelsPattern).toBeUndefined();
    expect(r.verbose).toBe(true);
  });

  it("--offline / --verbose / --dev", () => {
    const r = parseArgs(["--offline", "--verbose", "--dev"]);
    expect(r.offline).toBe(true);
    expect(r.verbose).toBe(true);
    expect(r.dev).toBe(true);
  });

  it("@file positional", () => {
    const r = parseArgs(["@src/main.ts", "@README.md", "hello", "world"]);
    expect(r.atFiles).toEqual(["src/main.ts", "README.md"]);
    expect(r.initialMessage).toBe("hello world");
  });

  it("plain <msg> positional joins words", () => {
    const r = parseArgs(["hello", "world", "how", "are", "you"]);
    expect(r.initialMessage).toBe("hello world how are you");
  });

  it("unknown flag surfaces an error but keeps parsing", () => {
    const r = parseArgs(["--bogus", "--verbose"]);
    expect(r.errors.length).toBe(1);
    expect(r.verbose).toBe(true);
  });

  it("missing value for string flag surfaces an error", () => {
    const r = parseArgs(["--provider"]);
    expect(r.errors.length).toBe(1);
  });
});

describe("parseArgs — subcommands", () => {
  it("serve with local HTTP flags", () => {
    const r = parseArgs([
      "serve",
      "--host",
      "127.0.0.1",
      "--port",
      "8787",
      "--api-key",
      "local",
      "--provider",
      "codex",
      "--model",
      "codex/default",
    ]);
    expect(r.subcommand).toEqual({
      kind: "serve",
      host: "127.0.0.1",
      port: 8787,
      apiKey: "local",
      provider: "codex",
      model: "codex/default",
    });
  });
  it("install <source>", () => {
    const r = parseArgs(["install", "@oni.bot/example"]);
    expect(r.subcommand).toEqual({ kind: "install", source: "@oni.bot/example", local: false });
  });
  it("install -l <source>", () => {
    const r = parseArgs(["install", "@oni.bot/example", "-l"]);
    expect(r.subcommand).toEqual({ kind: "install", source: "@oni.bot/example", local: true });
  });
  it("remove <source>", () => {
    const r = parseArgs(["remove", "foo"]);
    expect(r.subcommand).toMatchObject({ kind: "remove", source: "foo", local: false });
  });
  it("update [source]", () => {
    expect(parseArgs(["update"]).subcommand).toEqual({ kind: "update", source: undefined });
    expect(parseArgs(["update", "foo"]).subcommand).toEqual({ kind: "update", source: "foo" });
  });
  it("list", () => {
    expect(parseArgs(["list"]).subcommand).toEqual({ kind: "list" });
  });
  it("sessions", () => {
    expect(parseArgs(["sessions"]).subcommand).toEqual({ kind: "sessions" });
  });
  it("fork <session> <entry>", () => {
    const r = parseArgs(["fork", "sess-1", "entry-7"]);
    expect(r.subcommand).toEqual({ kind: "fork", session: "sess-1", entry: "entry-7" });
  });
  it("config", () => {
    expect(parseArgs(["config"]).subcommand).toEqual({ kind: "config" });
  });
  it("fork without args errors", () => {
    const r = parseArgs(["fork"]);
    expect(r.errors.length).toBe(1);
  });
});
