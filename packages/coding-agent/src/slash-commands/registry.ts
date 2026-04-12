export type SlashContext = Record<string, unknown>;

export type SlashResult = {
  /** Text to display back to the user. */
  text?: string;
  /** Signal that the caller should perform an action (exit, reload, etc.). */
  action?:
    | { type: "quit" }
    | { type: "reload" }
    | { type: "switch_session"; session_id: string }
    | { type: "new_session" }
    | { type: "fork"; entry_id: string }
    | { type: "compact"; custom_instructions?: string }
    | { type: "copy"; text: string }
    | { type: "login"; provider?: string }
    | { type: "logout"; provider?: string }
    | { type: "set_model"; provider: string; model_id: string }
    | { type: "rename_session"; name: string };
  /** Populated when the handler failed. */
  error?: string;
};

export type SlashHandler<C extends SlashContext = SlashContext> = (
  args: string,
  ctx: C,
) => Promise<SlashResult> | SlashResult;

export type SlashCommand<C extends SlashContext = SlashContext> = {
  name: string; // without leading slash
  description: string;
  aliases?: string[];
  /** When true, keep out of /help listings; used for internally-registered skills. */
  hidden?: boolean;
  handler: SlashHandler<C>;
};

export type ParsedSlash = { name: string; args: string };

export function parseSlash(raw: string): ParsedSlash | undefined {
  const text = raw.trim();
  if (!text.startsWith("/")) return undefined;
  const rest = text.slice(1);
  const space = rest.indexOf(" ");
  if (space < 0) return { name: rest, args: "" };
  return { name: rest.slice(0, space), args: rest.slice(space + 1).trim() };
}

export class SlashRegistry {
  private readonly commands = new Map<string, SlashCommand<SlashContext>>();
  private readonly aliases = new Map<string, string>();

  register<C extends SlashContext>(cmd: SlashCommand<C>): this {
    if (this.commands.has(cmd.name)) {
      // First-wins (extension collision): keep original, drop the new.
      return this;
    }
    this.commands.set(cmd.name, cmd as unknown as SlashCommand<SlashContext>);
    for (const alias of cmd.aliases ?? []) {
      if (!this.aliases.has(alias) && !this.commands.has(alias)) {
        this.aliases.set(alias, cmd.name);
      }
    }
    return this;
  }

  unregister(name: string): void {
    const cmd = this.commands.get(name);
    if (!cmd) return;
    this.commands.delete(name);
    for (const alias of cmd.aliases ?? []) {
      if (this.aliases.get(alias) === name) this.aliases.delete(alias);
    }
  }

  has(name: string): boolean {
    return this.commands.has(name) || this.aliases.has(name);
  }

  get(name: string): SlashCommand | undefined {
    const direct = this.commands.get(name);
    if (direct) return direct;
    const aliased = this.aliases.get(name);
    return aliased ? this.commands.get(aliased) : undefined;
  }

  list(): SlashCommand[] {
    return [...this.commands.values()];
  }

  visible(): SlashCommand[] {
    return this.list().filter((c) => !c.hidden);
  }

  async dispatch(raw: string, ctx: SlashContext): Promise<SlashResult> {
    const parsed = parseSlash(raw);
    if (!parsed) return { error: "not a slash command" };
    const cmd = this.get(parsed.name);
    if (!cmd) return { error: `unknown slash command: /${parsed.name}` };
    try {
      return await cmd.handler(parsed.args, ctx);
    } catch (e) {
      return { error: (e as Error).message ?? String(e) };
    }
  }
}
