import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { promises as fs } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionStore } from "../src/session-store.js";
import {
  packagesDir,
  runSubcommand,
  type NpmRunner,
  type SubcommandContext,
} from "../src/subcommands/index.js";

async function makeHarness(): Promise<{
  cwd: string;
  configRoot: string;
  store: SessionStore;
  clean: () => Promise<void>;
}> {
  const root = await mkdtemp(join(tmpdir(), "oni-sub-"));
  const cwd = join(root, "project");
  const configRoot = join(root, "configRoot");
  await fs.mkdir(cwd, { recursive: true });
  await fs.mkdir(configRoot, { recursive: true });
  const store = new SessionStore(join(configRoot, "sessions.db"));
  return {
    cwd,
    configRoot,
    store,
    clean: async () => {
      store.close();
      await rm(root, { recursive: true, force: true });
    },
  };
}

function mockNpm(reply: { code: number; stdout?: string; stderr?: string }): NpmRunner {
  return async () => ({
    code: reply.code,
    stdout: reply.stdout ?? "",
    stderr: reply.stderr ?? "",
  });
}

describe("packagesDir", () => {
  it("resolves local vs global", async () => {
    const h = await makeHarness();
    try {
      expect(packagesDir({ cwd: h.cwd, configRoot: h.configRoot, sessionStore: h.store }, true))
        .toBe(join(h.cwd, ".oni", "packages"));
      expect(packagesDir({ cwd: h.cwd, configRoot: h.configRoot, sessionStore: h.store }, false))
        .toBe(join(h.configRoot, "packages"));
    } finally {
      await h.clean();
    }
  });
});

describe("install", () => {
  let h: Awaited<ReturnType<typeof makeHarness>>;
  beforeEach(async () => { h = await makeHarness(); });
  afterEach(async () => { await h.clean(); });

  it("calls npm install and creates packages dir", async () => {
    const seenArgs: string[][] = [];
    const npm: NpmRunner = async (args) => {
      seenArgs.push(args);
      return { code: 0, stdout: "ok\n", stderr: "" };
    };
    const ctx: SubcommandContext = {
      cwd: h.cwd,
      configRoot: h.configRoot,
      sessionStore: h.store,
      npm,
    };
    const r = await runSubcommand({ kind: "install", source: "@oni.bot/example", local: false }, ctx);
    expect(r.exitCode).toBe(0);
    expect(seenArgs).toEqual([["install", "@oni.bot/example"]]);
    await fs.access(join(h.configRoot, "packages", "package.json"));
  });

  it("local install writes to .oni/packages", async () => {
    const seenCwds: string[] = [];
    const npm: NpmRunner = async (_args, cwd) => {
      seenCwds.push(cwd);
      return { code: 0, stdout: "", stderr: "" };
    };
    await runSubcommand(
      { kind: "install", source: "pkg", local: true },
      { cwd: h.cwd, configRoot: h.configRoot, sessionStore: h.store, npm },
    );
    expect(seenCwds[0]).toBe(join(h.cwd, ".oni", "packages"));
  });

  it("missing source → exit 1", async () => {
    const r = await runSubcommand(
      { kind: "install", source: "", local: false },
      { cwd: h.cwd, configRoot: h.configRoot, sessionStore: h.store, npm: mockNpm({ code: 0 }) },
    );
    expect(r.exitCode).toBe(1);
  });

  it("npm non-zero exit → exit 2 with stderr echo", async () => {
    const r = await runSubcommand(
      { kind: "install", source: "bad", local: false },
      {
        cwd: h.cwd,
        configRoot: h.configRoot,
        sessionStore: h.store,
        npm: mockNpm({ code: 1, stderr: "ENOMETA: not found" }),
      },
    );
    expect(r.exitCode).toBe(2);
    expect(r.error).toMatch(/ENOMETA/);
  });
});

describe("remove", () => {
  let h: Awaited<ReturnType<typeof makeHarness>>;
  beforeEach(async () => { h = await makeHarness(); });
  afterEach(async () => { await h.clean(); });

  it("calls npm uninstall", async () => {
    const seen: string[][] = [];
    const npm: NpmRunner = async (args) => { seen.push(args); return { code: 0, stdout: "", stderr: "" }; };
    const r = await runSubcommand(
      { kind: "remove", source: "x", local: false },
      { cwd: h.cwd, configRoot: h.configRoot, sessionStore: h.store, npm },
    );
    expect(r.exitCode).toBe(0);
    expect(seen[0]).toEqual(["uninstall", "x"]);
  });
});

describe("update", () => {
  let h: Awaited<ReturnType<typeof makeHarness>>;
  beforeEach(async () => { h = await makeHarness(); });
  afterEach(async () => { await h.clean(); });

  it("reports 'nothing to update' when no packages dir", async () => {
    const r = await runSubcommand(
      { kind: "update" },
      { cwd: h.cwd, configRoot: h.configRoot, sessionStore: h.store, npm: mockNpm({ code: 0 }) },
    );
    expect(r.exitCode).toBe(0);
    expect(r.output).toMatch(/nothing to update/);
  });

  it("runs npm update when packages exist", async () => {
    await fs.mkdir(join(h.configRoot, "packages"), { recursive: true });
    await fs.writeFile(
      join(h.configRoot, "packages", "package.json"),
      JSON.stringify({ name: "oni-packages", dependencies: { x: "1.0.0" } }),
    );
    const seen: string[][] = [];
    const npm: NpmRunner = async (args) => { seen.push(args); return { code: 0, stdout: "updated\n", stderr: "" }; };
    await runSubcommand(
      { kind: "update" },
      { cwd: h.cwd, configRoot: h.configRoot, sessionStore: h.store, npm },
    );
    expect(seen[0]).toEqual(["update"]);
  });

  it("targets a specific package when source is given", async () => {
    await fs.mkdir(join(h.configRoot, "packages"), { recursive: true });
    await fs.writeFile(join(h.configRoot, "packages", "package.json"), "{}");
    const seen: string[][] = [];
    const npm: NpmRunner = async (args) => { seen.push(args); return { code: 0, stdout: "", stderr: "" }; };
    await runSubcommand(
      { kind: "update", source: "foo" },
      { cwd: h.cwd, configRoot: h.configRoot, sessionStore: h.store, npm },
    );
    expect(seen[0]).toEqual(["update", "foo"]);
  });
});

describe("list", () => {
  let h: Awaited<ReturnType<typeof makeHarness>>;
  beforeEach(async () => { h = await makeHarness(); });
  afterEach(async () => { await h.clean(); });

  it("reports 'no packages installed' when empty", async () => {
    const r = await runSubcommand(
      { kind: "list" },
      { cwd: h.cwd, configRoot: h.configRoot, sessionStore: h.store },
    );
    expect(r.output).toMatch(/no packages/);
  });

  it("lists global + local, handling scoped packages", async () => {
    const globalNm = join(h.configRoot, "packages", "node_modules");
    const localNm = join(h.cwd, ".oni", "packages", "node_modules");
    await fs.mkdir(join(globalNm, "@oni.bot", "pluginA"), { recursive: true });
    await fs.mkdir(join(globalNm, "plain-pkg"), { recursive: true });
    await fs.mkdir(join(localNm, "local-only"), { recursive: true });
    await fs.mkdir(join(globalNm, ".bin"), { recursive: true }); // should be skipped

    const r = await runSubcommand(
      { kind: "list" },
      { cwd: h.cwd, configRoot: h.configRoot, sessionStore: h.store },
    );
    expect(r.output).toContain("global:");
    expect(r.output).toContain("@oni.bot/pluginA");
    expect(r.output).toContain("plain-pkg");
    expect(r.output).toContain("project (.oni/packages):");
    expect(r.output).toContain("local-only");
    expect(r.output).not.toContain(".bin");
  });
});

describe("sessions", () => {
  let h: Awaited<ReturnType<typeof makeHarness>>;
  beforeEach(async () => { h = await makeHarness(); });
  afterEach(async () => { await h.clean(); });

  it("prints 'no sessions' when empty", async () => {
    const r = await runSubcommand({ kind: "sessions" }, { cwd: h.cwd, configRoot: h.configRoot, sessionStore: h.store });
    expect(r.output).toBe("no sessions\n");
  });

  it("prints sessions as a formatted table", async () => {
    h.store.create({ cwd: "/tmp", model: "m", firstUserMessage: "alpha beta" });
    const r = await runSubcommand({ kind: "sessions" }, { cwd: h.cwd, configRoot: h.configRoot, sessionStore: h.store });
    expect(r.output).toContain("alpha beta");
    expect(r.output).toContain("id");
  });
});

describe("fork", () => {
  let h: Awaited<ReturnType<typeof makeHarness>>;
  beforeEach(async () => { h = await makeHarness(); });
  afterEach(async () => { await h.clean(); });

  it("rejects missing session/entry", async () => {
    const r = await runSubcommand(
      { kind: "fork", session: "", entry: "" },
      { cwd: h.cwd, configRoot: h.configRoot, sessionStore: h.store },
    );
    expect(r.exitCode).toBe(1);
  });

  it("accepts id prefixes and branches successfully", async () => {
    const meta = h.store.create({ cwd: "/tmp", model: "m", firstUserMessage: "hi" });
    const entry = h.store.appendEntry({ thread_id: meta.id, parent_id: null, kind: "message", payload: { role: "user", content: "x" } });
    const r = await runSubcommand(
      { kind: "fork", session: meta.id.slice(0, 8), entry: entry.id.slice(0, 8) },
      { cwd: h.cwd, configRoot: h.configRoot, sessionStore: h.store },
    );
    expect(r.exitCode).toBe(0);
    expect(r.output).toMatch(/forked/);
  });

  it("errors when the session prefix doesn't match", async () => {
    const r = await runSubcommand(
      { kind: "fork", session: "nope", entry: "nope" },
      { cwd: h.cwd, configRoot: h.configRoot, sessionStore: h.store },
    );
    expect(r.exitCode).toBe(1);
    expect(r.error).toMatch(/no session/);
  });
});

describe("config", () => {
  let h: Awaited<ReturnType<typeof makeHarness>>;
  beforeEach(async () => { h = await makeHarness(); });
  afterEach(async () => { await h.clean(); });

  it("prints all config paths", async () => {
    const r = await runSubcommand({ kind: "config" }, { cwd: h.cwd, configRoot: h.configRoot, sessionStore: h.store });
    expect(r.output).toContain("config root:");
    expect(r.output).toContain("global settings:");
    expect(r.output).toContain("auth:");
    expect(r.output).toContain("models:");
    expect(r.output).toContain("keybindings:");
    expect(r.output).toContain("project settings:");
  });
});
