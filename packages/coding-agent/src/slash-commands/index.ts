import { SlashRegistry, type SlashCommand, type SlashContext, type SlashResult } from "./registry.js";
import type { SessionStore } from "../session-store.js";
import type { ModelRecord } from "../model-resolver.js";
import type { Settings, Skill } from "../types.js";
import type { AuthStorage } from "../auth-storage.js";

export type BuiltinSlashContext = SlashContext & {
  sessionStore: SessionStore;
  currentSessionId: string | null;
  modelRegistry: readonly ModelRecord[];
  settings: Settings;
  skills: readonly Skill[];
  authStorage?: AuthStorage;
  /** Returns the most recent assistant message body — used by /copy. */
  lastAssistantText?: () => string | undefined;
};

function ok(text: string): SlashResult {
  return { text };
}

function err(msg: string): SlashResult {
  return { error: msg };
}

/** Register every PRP §13 v1 slash command (minus deferred /share, /export, /import). */
export function registerBuiltinSlashes(registry: SlashRegistry): SlashRegistry {
  const cmds: SlashCommand<BuiltinSlashContext>[] = [
    {
      name: "compact",
      description: "Force compaction now (with optional custom instructions)",
      handler: (args) =>
        args.length > 0
          ? { text: "queued compaction", action: { type: "compact", custom_instructions: args } }
          : { text: "queued compaction", action: { type: "compact" } },
    },
    {
      name: "tree",
      description: "Show the session entry tree",
      handler: (_args, ctx: BuiltinSlashContext) => {
        if (!ctx.currentSessionId) return err("no active session");
        const entries = ctx.sessionStore.entries(ctx.currentSessionId);
        const rendered = entries
          .map((e) => `  ${e.id.slice(0, 8)} [${e.kind}] ${e.parent_id ? `↳${e.parent_id.slice(0, 8)}` : "(root)"}`)
          .join("\n");
        return ok(rendered || "(no entries yet)");
      },
    },
    {
      name: "fork",
      description: "Fork from a specific entry (interactive picker in TUI; plain id accepted here)",
      handler: (args) => {
        if (!args) return err("/fork needs an entry id (or use the interactive picker via Double-Escape)");
        return { text: `forking from entry ${args}`, action: { type: "fork", entry_id: args } };
      },
    },
    {
      name: "new",
      description: "Start a new session",
      handler: () => ({ text: "starting new session", action: { type: "new_session" } }),
    },
    {
      name: "resume",
      description: "Resume the most recent session",
      handler: (_args, ctx: BuiltinSlashContext) => {
        const list = ctx.sessionStore.list();
        const most = list[0];
        if (!most) return err("no prior sessions to resume");
        return { text: `resuming ${most.id}`, action: { type: "switch_session", session_id: most.id } };
      },
    },
    {
      name: "model",
      description: "List or switch models. Usage: /model or /model <provider>/<id>",
      handler: (args, ctx: BuiltinSlashContext) => {
        if (!args) {
          return ok(
            ctx.modelRegistry.map((m) => `  ${m.provider}/${m.id}${m.isAlias ? " (alias)" : ""}`).join("\n"),
          );
        }
        const slash = args.indexOf("/");
        const provider = slash > 0 ? args.slice(0, slash) : args;
        const id = slash > 0 ? args.slice(slash + 1) : "";
        const match = ctx.modelRegistry.find((m) => m.provider === provider && m.id === id);
        if (!match) return err(`unknown model: ${args}`);
        return { text: `model -> ${provider}/${id}`, action: { type: "set_model", provider, model_id: id } };
      },
    },
    {
      name: "scoped-models",
      description: "List models matching settings.enabled_models",
      handler: (_args, ctx: BuiltinSlashContext) => {
        const allowed = ctx.settings.enabled_models ?? [];
        if (allowed.length === 0) return ok("no enabled_models set — /model shows the full registry");
        const rows = ctx.modelRegistry.filter((m) =>
          allowed.some((pat) => `${m.provider}/${m.id}` === pat || m.id === pat),
        );
        return ok(rows.map((m) => `  ${m.provider}/${m.id}`).join("\n") || "(no matches)");
      },
    },
    {
      name: "settings",
      description: "Show current (merged) settings",
      handler: (_args, ctx: BuiltinSlashContext) => ok(JSON.stringify(ctx.settings, null, 2)),
    },
    {
      name: "session",
      description: "Show the active session",
      handler: (_args, ctx: BuiltinSlashContext) => {
        if (!ctx.currentSessionId) return ok("no active session");
        const meta = ctx.sessionStore.get(ctx.currentSessionId);
        return meta ? ok(JSON.stringify(meta, null, 2)) : err("session not found");
      },
    },
    {
      name: "name",
      description: "Rename the current session. Usage: /name <new-name>",
      handler: (args) => {
        if (!args) return err('/name requires a new name');
        return { text: `renamed to ${args}`, action: { type: "rename_session", name: args } };
      },
    },
    {
      name: "copy",
      description: "Copy the most recent assistant reply (clipboard support deferred per PRP D7)",
      handler: (_args, ctx: BuiltinSlashContext) => {
        const text = ctx.lastAssistantText?.();
        if (!text) return err("no assistant reply to copy");
        return { text: "copied last assistant reply", action: { type: "copy", text } };
      },
    },
    {
      name: "login",
      description: "Log in to a provider (Anthropic OAuth in v1). Usage: /login [provider]",
      handler: (args) => {
        const provider = args.trim() || "anthropic";
        return { text: `login requested for ${provider}`, action: { type: "login", provider } };
      },
    },
    {
      name: "logout",
      description: "Clear the stored auth for a provider. Usage: /logout [provider]",
      handler: async (args, ctx: BuiltinSlashContext) => {
        const provider = args.trim() || "anthropic";
        if (ctx.authStorage) await ctx.authStorage.delete(provider);
        return { text: `logged out of ${provider}`, action: { type: "logout", provider } };
      },
    },
    {
      name: "help",
      description: "List available slash commands",
      aliases: ["hotkeys"],
      handler: (_args, _ctx: BuiltinSlashContext) => {
        // ctx.registry would be circular; instead render from the registry closed over below.
        const lines = registry
          .visible()
          .map((c) => `  /${c.name.padEnd(16, " ")} ${c.description}`);
        return ok(lines.join("\n"));
      },
    },
    {
      name: "changelog",
      description: "Print the changelog (package CHANGELOG.md)",
      handler: () => ok("changelog not yet bundled — see README for recent changes"),
    },
    {
      name: "reload",
      description: "Reload extensions and skills",
      handler: () => ({ text: "reloading", action: { type: "reload" } }),
    },
    {
      name: "quit",
      description: "Exit oni",
      aliases: ["exit"],
      handler: () => ({ text: "bye", action: { type: "quit" } }),
    },
  ];
  for (const cmd of cmds) registry.register(cmd);
  return registry;
}

/**
 * Register `/skill:<name>` handlers for each discovered skill when the user
 * has enabled `settings.enable_skill_commands`. Each auto-registered handler
 * emits a `text` response pointing at the skill's description; real skill
 * invocation goes through the graph prompt path (future: wire to prompt hook).
 */
export function registerSkillCommands(
  registry: SlashRegistry,
  skills: readonly Skill[],
  opts: { enabled: boolean },
): void {
  if (!opts.enabled) return;
  for (const skill of skills) {
    if (skill.disableModelInvocation) continue;
    const name = `skill:${skill.name}`;
    if (registry.has(name)) continue;
    registry.register({
      name,
      description: skill.description,
      hidden: false,
      handler: () => ({ text: `invoking skill ${skill.name}` }),
    });
  }
}

export { SlashRegistry, parseSlash } from "./registry.js";
export type { SlashCommand, SlashContext, SlashHandler, SlashResult, ParsedSlash } from "./registry.js";
