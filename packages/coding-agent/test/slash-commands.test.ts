import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionStore } from "../src/session-store.js";
import {
  SlashRegistry,
  parseSlash,
  registerBuiltinSlashes,
  registerSkillCommands,
  type BuiltinSlashContext,
} from "../src/slash-commands/index.js";
import { defaultSettings } from "../src/defaults.js";
import type { ModelRecord } from "../src/model-resolver.js";
import { AuthStorage } from "../src/auth-storage.js";
import type { Skill } from "../src/types.js";

const MODELS: ModelRecord[] = [
  { provider: "anthropic", id: "claude-sonnet-4-6", isAlias: true },
  { provider: "openai", id: "gpt-4o", isAlias: true },
];

async function makeCtx(): Promise<{ ctx: BuiltinSlashContext; clean: () => Promise<void> }> {
  const root = await mkdtemp(join(tmpdir(), "oni-slash-"));
  const store = new SessionStore(join(root, "s.db"));
  const authStorage = new AuthStorage(join(root, "auth.json"));
  const ctx: BuiltinSlashContext = {
    sessionStore: store,
    currentSessionId: null,
    modelRegistry: MODELS,
    settings: defaultSettings(),
    skills: [],
    authStorage,
  };
  return {
    ctx,
    clean: async () => {
      store.close();
      await rm(root, { recursive: true, force: true });
    },
  };
}

describe("parseSlash", () => {
  it("extracts name with no args", () => {
    expect(parseSlash("/quit")).toEqual({ name: "quit", args: "" });
  });
  it("splits on first space", () => {
    expect(parseSlash("/name my session")).toEqual({ name: "name", args: "my session" });
  });
  it("trims whitespace", () => {
    expect(parseSlash("  /compact focus on files ")).toEqual({ name: "compact", args: "focus on files" });
  });
  it("returns undefined for non-slash", () => {
    expect(parseSlash("hello")).toBeUndefined();
  });
});

describe("SlashRegistry basics", () => {
  it("register + get + has + list", () => {
    const r = new SlashRegistry();
    r.register({ name: "ping", description: "pong", handler: () => ({ text: "pong" }) });
    expect(r.has("ping")).toBe(true);
    expect(r.get("ping")?.description).toBe("pong");
    expect(r.list().length).toBe(1);
  });

  it("aliases resolve to the primary command", () => {
    const r = new SlashRegistry();
    r.register({ name: "help", description: "h", aliases: ["hotkeys", "?"], handler: () => ({ text: "" }) });
    expect(r.get("hotkeys")?.name).toBe("help");
    expect(r.get("?")?.name).toBe("help");
    expect(r.has("hotkeys")).toBe(true);
  });

  it("first-wins on name collision", () => {
    const r = new SlashRegistry();
    r.register({ name: "x", description: "first", handler: () => ({ text: "a" }) });
    r.register({ name: "x", description: "second", handler: () => ({ text: "b" }) });
    expect(r.get("x")?.description).toBe("first");
  });

  it("unknown command yields an error via dispatch", async () => {
    const r = new SlashRegistry();
    const out = await r.dispatch("/nope", {});
    expect(out.error).toMatch(/unknown slash command/);
  });

  it("handler throw becomes an error result (never throws)", async () => {
    const r = new SlashRegistry();
    r.register({
      name: "boom",
      description: "",
      handler: () => {
        throw new Error("kaboom");
      },
    });
    const out = await r.dispatch("/boom", {});
    expect(out.error).toBe("kaboom");
  });

  it("visible() filters hidden entries", () => {
    const r = new SlashRegistry();
    r.register({ name: "a", description: "", handler: () => ({}) });
    r.register({ name: "b", description: "", hidden: true, handler: () => ({}) });
    expect(r.visible().map((c) => c.name)).toEqual(["a"]);
  });
});

describe("registerBuiltinSlashes", () => {
  let harness: Awaited<ReturnType<typeof makeCtx>>;
  beforeEach(async () => { harness = await makeCtx(); });
  afterEach(async () => { await harness.clean(); });

  it("registers every PRP §13 v1 command name", () => {
    const r = registerBuiltinSlashes(new SlashRegistry());
    const names = r.list().map((c) => c.name).sort();
    expect(names).toEqual([
      "changelog",
      "compact",
      "copy",
      "fork",
      "help",
      "login",
      "logout",
      "model",
      "name",
      "new",
      "quit",
      "reload",
      "resume",
      "scoped-models",
      "session",
      "settings",
      "tree",
    ].sort());
    expect(r.get("hotkeys")?.name).toBe("help");
    expect(r.get("exit")?.name).toBe("quit");
  });

  it("/compact with args queues an action with custom_instructions", async () => {
    const r = registerBuiltinSlashes(new SlashRegistry());
    const out = await r.dispatch("/compact focus on files", harness.ctx);
    expect(out.action).toEqual({ type: "compact", custom_instructions: "focus on files" });
  });

  it("/new returns a new_session action", async () => {
    const r = registerBuiltinSlashes(new SlashRegistry());
    const out = await r.dispatch("/new", harness.ctx);
    expect(out.action).toEqual({ type: "new_session" });
  });

  it("/resume returns switch_session for the most recent session", async () => {
    const meta = harness.ctx.sessionStore.create({ cwd: "/tmp", model: "m", firstUserMessage: "hello" });
    const r = registerBuiltinSlashes(new SlashRegistry());
    const out = await r.dispatch("/resume", harness.ctx);
    expect(out.action).toEqual({ type: "switch_session", session_id: meta.id });
  });

  it("/resume errors when there are no prior sessions", async () => {
    const r = registerBuiltinSlashes(new SlashRegistry());
    const out = await r.dispatch("/resume", harness.ctx);
    expect(out.error).toMatch(/no prior sessions/);
  });

  it("/model lists by default", async () => {
    const r = registerBuiltinSlashes(new SlashRegistry());
    const out = await r.dispatch("/model", harness.ctx);
    expect(out.text).toContain("claude-sonnet-4-6");
    expect(out.text).toContain("gpt-4o");
  });

  it("/model provider/id returns set_model action", async () => {
    const r = registerBuiltinSlashes(new SlashRegistry());
    const out = await r.dispatch("/model anthropic/claude-sonnet-4-6", harness.ctx);
    expect(out.action).toEqual({ type: "set_model", provider: "anthropic", model_id: "claude-sonnet-4-6" });
  });

  it("/settings dumps the merged settings object", async () => {
    const r = registerBuiltinSlashes(new SlashRegistry());
    const out = await r.dispatch("/settings", harness.ctx);
    expect(out.text).toContain('"theme"');
  });

  it("/session shows the current session when one is active", async () => {
    const meta = harness.ctx.sessionStore.create({ cwd: "/tmp", model: "m" });
    harness.ctx.currentSessionId = meta.id;
    const r = registerBuiltinSlashes(new SlashRegistry());
    const out = await r.dispatch("/session", harness.ctx);
    expect(out.text).toContain(meta.id);
  });

  it("/name requires an argument", async () => {
    const r = registerBuiltinSlashes(new SlashRegistry());
    const out = await r.dispatch("/name", harness.ctx);
    expect(out.error).toMatch(/requires a new name/);
  });

  it("/name sets rename_session action", async () => {
    const r = registerBuiltinSlashes(new SlashRegistry());
    const out = await r.dispatch("/name my thing", harness.ctx);
    expect(out.action).toEqual({ type: "rename_session", name: "my thing" });
  });

  it("/copy uses ctx.lastAssistantText if available", async () => {
    const r = registerBuiltinSlashes(new SlashRegistry());
    harness.ctx.lastAssistantText = () => "the reply";
    const out = await r.dispatch("/copy", harness.ctx);
    expect(out.action).toEqual({ type: "copy", text: "the reply" });
  });

  it("/logout clears the auth entry", async () => {
    await harness.ctx.authStorage!.set("anthropic", { type: "api_key", key: "k" });
    const r = registerBuiltinSlashes(new SlashRegistry());
    const out = await r.dispatch("/logout anthropic", harness.ctx);
    expect(out.action).toEqual({ type: "logout", provider: "anthropic" });
    expect(await harness.ctx.authStorage!.get("anthropic")).toBeUndefined();
  });

  it("/help lists every visible command", async () => {
    const r = registerBuiltinSlashes(new SlashRegistry());
    const out = await r.dispatch("/help", harness.ctx);
    expect(out.text).toContain("/compact");
    expect(out.text).toContain("/quit");
  });

  it("/hotkeys is aliased to /help", async () => {
    const r = registerBuiltinSlashes(new SlashRegistry());
    const out = await r.dispatch("/hotkeys", harness.ctx);
    expect(out.text).toContain("/compact");
  });

  it("/quit returns the quit action", async () => {
    const r = registerBuiltinSlashes(new SlashRegistry());
    const out = await r.dispatch("/quit", harness.ctx);
    expect(out.action).toEqual({ type: "quit" });
  });

  it("/reload returns the reload action", async () => {
    const r = registerBuiltinSlashes(new SlashRegistry());
    const out = await r.dispatch("/reload", harness.ctx);
    expect(out.action).toEqual({ type: "reload" });
  });
});

describe("registerSkillCommands", () => {
  let harness: Awaited<ReturnType<typeof makeCtx>>;
  beforeEach(async () => { harness = await makeCtx(); });
  afterEach(async () => { await harness.clean(); });

  const SKILLS: Skill[] = [
    { name: "one", description: "does one", path: "/a", source: "project", disableModelInvocation: false, body: "" },
    { name: "two", description: "hidden", path: "/b", source: "project", disableModelInvocation: true, body: "" },
  ];

  it("registers /skill:<name> only when enabled", () => {
    const off = new SlashRegistry();
    registerSkillCommands(off, SKILLS, { enabled: false });
    expect(off.has("skill:one")).toBe(false);

    const on = new SlashRegistry();
    registerSkillCommands(on, SKILLS, { enabled: true });
    expect(on.has("skill:one")).toBe(true);
    // disable-model-invocation skills are skipped.
    expect(on.has("skill:two")).toBe(false);
  });
});
