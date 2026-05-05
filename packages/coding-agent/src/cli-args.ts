import type { ThinkingLevel } from "./types.js";

export type Mode = "interactive" | "print" | "rpc";
export type PrintFormat = "text" | "json";

export type SubcommandKind =
  | "serve"
  | "install"
  | "remove"
  | "update"
  | "list"
  | "sessions"
  | "fork"
  | "config";

export type Subcommand =
  | {
      kind: "serve";
      host?: string;
      port?: number;
      apiKey?: string;
      provider?: string;
      model?: string;
    }
  | { kind: "install"; source: string; local: boolean }
  | { kind: "remove"; source: string; local: boolean }
  | { kind: "update"; source?: string }
  | { kind: "list" }
  | { kind: "sessions" }
  | { kind: "fork"; session: string; entry: string }
  | { kind: "config" };

export type ParsedArgs = {
  help: boolean;
  version: boolean;
  mode?: Mode;
  printFormat?: PrintFormat;
  print: boolean;
  continueSession: boolean;
  session?: string;
  fork?: string;
  noSession: boolean;
  sessionDir?: string;
  provider?: string;
  model?: string;
  apiKey?: string;
  thinking?: ThinkingLevel;
  systemPrompt?: string;
  appendSystemPrompt?: string;
  tools?: string[];
  noTools: boolean;
  models?: string[];
  extensions: string[];
  noExtensions: boolean;
  skills: string[];
  noSkills: boolean;
  promptTemplates: string[];
  noPromptTemplates: boolean;
  theme?: string;
  noThemes: boolean;
  exportPath?: string;
  listModels: boolean;
  listModelsPattern?: string;
  offline: boolean;
  verbose: boolean;
  dev: boolean;
  atFiles: string[];
  initialMessage?: string;
  subcommand?: Subcommand;
  errors: string[];
  warnings: string[];
};

const THINKING_LEVELS: ThinkingLevel[] = ["off", "minimal", "low", "medium", "high", "xhigh"];
const SUBCOMMANDS: SubcommandKind[] = [
  "serve",
  "install",
  "remove",
  "update",
  "list",
  "sessions",
  "fork",
  "config",
];

function emptyArgs(): ParsedArgs {
  return {
    help: false,
    version: false,
    print: false,
    continueSession: false,
    noSession: false,
    noTools: false,
    extensions: [],
    noExtensions: false,
    skills: [],
    noSkills: false,
    promptTemplates: [],
    noPromptTemplates: false,
    noThemes: false,
    listModels: false,
    offline: false,
    verbose: false,
    dev: false,
    atFiles: [],
    errors: [],
    warnings: [],
  };
}

/**
 * Flag spec table. `alias` is the short form (without dash). `kind` tells the
 * parser how to consume the next token (if any).
 */
type FlagKind =
  | "boolean" // consumes no value
  | "string" // consumes a single value
  | "repeatable"; // consumes a single value, appends to an array

type FlagSpec = {
  long: string;
  alias?: string;
  kind: FlagKind;
  apply: (args: ParsedArgs, value: string | undefined) => void;
};

const FLAGS: FlagSpec[] = [
  { long: "help", alias: "h", kind: "boolean", apply: (a) => (a.help = true) },
  { long: "version", alias: "v", kind: "boolean", apply: (a) => (a.version = true) },
  {
    long: "mode",
    kind: "string",
    apply: (a, v) => {
      if (!v) return void a.errors.push("--mode requires a value (text|json|rpc)");
      if (v === "rpc") {
        a.mode = "rpc";
      } else if (v === "text" || v === "json") {
        a.mode = "print";
        a.printFormat = v;
      } else {
        a.errors.push(`--mode: invalid value "${v}" (expected text|json|rpc)`);
      }
    },
  },
  { long: "print", alias: "p", kind: "boolean", apply: (a) => (a.print = true) },
  { long: "continue", alias: "c", kind: "boolean", apply: (a) => (a.continueSession = true) },
  { long: "resume", alias: "r", kind: "boolean", apply: (a) => (a.continueSession = true) },
  { long: "session", kind: "string", apply: (a, v) => (a.session = v) },
  { long: "fork", kind: "string", apply: (a, v) => (a.fork = v) },
  { long: "no-session", kind: "boolean", apply: (a) => (a.noSession = true) },
  { long: "session-dir", kind: "string", apply: (a, v) => (a.sessionDir = v) },
  { long: "provider", kind: "string", apply: (a, v) => (a.provider = v) },
  { long: "model", kind: "string", apply: (a, v) => (a.model = v) },
  { long: "api-key", kind: "string", apply: (a, v) => (a.apiKey = v) },
  {
    long: "thinking",
    kind: "string",
    apply: (a, v) => {
      if (!v) return void a.errors.push("--thinking requires a value");
      if ((THINKING_LEVELS as string[]).includes(v)) {
        a.thinking = v as ThinkingLevel;
      } else {
        a.errors.push(
          `--thinking: invalid level "${v}" (expected ${THINKING_LEVELS.join("|")})`,
        );
      }
    },
  },
  { long: "system-prompt", kind: "string", apply: (a, v) => (a.systemPrompt = v) },
  { long: "append-system-prompt", kind: "string", apply: (a, v) => (a.appendSystemPrompt = v) },
  {
    long: "tools",
    kind: "string",
    apply: (a, v) => {
      a.tools = (v ?? "").split(",").map((s) => s.trim()).filter(Boolean);
    },
  },
  { long: "no-tools", kind: "boolean", apply: (a) => (a.noTools = true) },
  {
    long: "models",
    kind: "string",
    apply: (a, v) => {
      a.models = (v ?? "").split(",").map((s) => s.trim()).filter(Boolean);
    },
  },
  {
    long: "extension",
    alias: "e",
    kind: "repeatable",
    apply: (a, v) => {
      if (v !== undefined) a.extensions.push(v);
    },
  },
  {
    long: "no-extensions",
    alias: "ne",
    kind: "boolean",
    apply: (a) => (a.noExtensions = true),
  },
  {
    long: "skill",
    kind: "repeatable",
    apply: (a, v) => {
      if (v !== undefined) a.skills.push(v);
    },
  },
  { long: "no-skills", alias: "ns", kind: "boolean", apply: (a) => (a.noSkills = true) },
  {
    long: "prompt-template",
    kind: "repeatable",
    apply: (a, v) => {
      if (v !== undefined) a.promptTemplates.push(v);
    },
  },
  {
    long: "no-prompt-templates",
    alias: "np",
    kind: "boolean",
    apply: (a) => (a.noPromptTemplates = true),
  },
  { long: "theme", kind: "string", apply: (a, v) => (a.theme = v) },
  { long: "no-themes", kind: "boolean", apply: (a) => (a.noThemes = true) },
  {
    long: "export",
    kind: "string",
    apply: (a, v) => {
      a.exportPath = v;
      a.warnings.push("--export is not yet implemented (deferred to v1.1); flag ignored");
    },
  },
  {
    long: "list-models",
    kind: "string",
    apply: (a, v) => {
      a.listModels = true;
      if (v) a.listModelsPattern = v;
    },
  },
  { long: "offline", kind: "boolean", apply: (a) => (a.offline = true) },
  { long: "verbose", kind: "boolean", apply: (a) => (a.verbose = true) },
  { long: "dev", kind: "boolean", apply: (a) => (a.dev = true) },
];

const LONG_LOOKUP = new Map<string, FlagSpec>(FLAGS.map((f) => [f.long, f]));
const SHORT_LOOKUP = new Map<string, FlagSpec>(
  FLAGS.filter((f) => f.alias !== undefined).map((f) => [f.alias as string, f]),
);

/**
 * --list-models is a "string with optional value" flag — it's valid both as
 * `--list-models` (no pattern) and `--list-models sonnet`. To keep the parser
 * simple we special-case it during consumption.
 */
function takesOptionalValue(spec: FlagSpec): boolean {
  return spec.long === "list-models";
}

export function parseArgs(argv: readonly string[]): ParsedArgs {
  const args = emptyArgs();
  let i = 0;

  // Peel a subcommand if the first positional is a known subcommand word.
  const first = argv[0];
  if (first !== undefined && (SUBCOMMANDS as string[]).includes(first)) {
    i = 1;
    args.subcommand = parseSubcommand(first as SubcommandKind, argv, args);
    // Subcommand consumes the rest; stop here.
    return args;
  }

  while (i < argv.length) {
    const token = argv[i] as string;

    if (token === "--") {
      // Treat remainder as positional.
      for (let j = i + 1; j < argv.length; j++) {
        consumePositional(argv[j] as string, args);
      }
      break;
    }

    if (token.startsWith("--")) {
      const body = token.slice(2);
      const eq = body.indexOf("=");
      const name = eq >= 0 ? body.slice(0, eq) : body;
      const inlineValue = eq >= 0 ? body.slice(eq + 1) : undefined;
      const spec = LONG_LOOKUP.get(name);
      if (!spec) {
        args.errors.push(`unknown flag: --${name}`);
        i += 1;
        continue;
      }
      i = applyFlag(spec, argv, i, inlineValue, args);
      continue;
    }

    if (token.startsWith("-") && token.length > 1) {
      // Short flags: `-p`, `-v`, `-c`, `-ne`, `-ns`, `-np`. No bundling.
      const body = token.slice(1);
      const eq = body.indexOf("=");
      const name = eq >= 0 ? body.slice(0, eq) : body;
      const inlineValue = eq >= 0 ? body.slice(eq + 1) : undefined;
      const spec = SHORT_LOOKUP.get(name);
      if (!spec) {
        args.errors.push(`unknown flag: -${name}`);
        i += 1;
        continue;
      }
      i = applyFlag(spec, argv, i, inlineValue, args);
      continue;
    }

    // Positional.
    consumePositional(token, args);
    i += 1;
  }

  return args;
}

function applyFlag(
  spec: FlagSpec,
  argv: readonly string[],
  index: number,
  inlineValue: string | undefined,
  args: ParsedArgs,
): number {
  if (spec.kind === "boolean") {
    if (inlineValue !== undefined) {
      args.errors.push(`--${spec.long} takes no value`);
    }
    spec.apply(args, undefined);
    return index + 1;
  }

  // string / repeatable
  if (inlineValue !== undefined) {
    spec.apply(args, inlineValue);
    return index + 1;
  }

  const next = argv[index + 1];
  if (takesOptionalValue(spec)) {
    // Consume the next token ONLY if it doesn't look like a flag.
    if (next !== undefined && !next.startsWith("-")) {
      spec.apply(args, next);
      return index + 2;
    }
    spec.apply(args, undefined);
    return index + 1;
  }

  if (next === undefined) {
    args.errors.push(`--${spec.long} requires a value`);
    return index + 1;
  }
  spec.apply(args, next);
  return index + 2;
}

function consumePositional(token: string, args: ParsedArgs): void {
  if (token.startsWith("@")) {
    args.atFiles.push(token.slice(1));
    return;
  }
  // Concatenate free-form message tokens.
  args.initialMessage = args.initialMessage === undefined ? token : `${args.initialMessage} ${token}`;
}

function parseSubcommand(
  kind: SubcommandKind,
  argv: readonly string[],
  args: ParsedArgs,
): Subcommand {
  const rest = argv.slice(1);
  const hasLocal = rest.includes("-l") || rest.includes("--local");
  const stripped = rest.filter((t) => t !== "-l" && t !== "--local");

  switch (kind) {
    case "serve": {
      const out: Extract<Subcommand, { kind: "serve" }> = { kind };
      for (let i = 0; i < rest.length; i++) {
        const token = rest[i] as string;
        const [name, inlineValue] = token.startsWith("--") && token.includes("=")
          ? token.slice(2).split(/=(.*)/s, 2)
          : [token.startsWith("--") ? token.slice(2) : token, undefined];
        const readValue = (): string | undefined => {
          if (inlineValue !== undefined) return inlineValue;
          i += 1;
          return rest[i];
        };
        if (name === "host") {
          out.host = readValue();
        } else if (name === "port") {
          const raw = readValue();
          const port = raw ? Number(raw) : NaN;
          if (!Number.isInteger(port) || port <= 0 || port > 65535) {
            args.errors.push("oni serve: --port must be a number from 1 to 65535");
          } else {
            out.port = port;
          }
        } else if (name === "api-key") {
          out.apiKey = readValue();
        } else if (name === "provider") {
          out.provider = readValue();
        } else if (name === "model") {
          out.model = readValue();
        } else {
          args.errors.push(`oni serve: unknown flag ${token}`);
        }
      }
      return out;
    }
    case "install":
    case "remove": {
      const source = stripped[0];
      if (!source) {
        args.errors.push(`oni ${kind}: missing <source>`);
        return { kind, source: "", local: hasLocal };
      }
      return { kind, source, local: hasLocal };
    }
    case "update": {
      return { kind, source: stripped[0] };
    }
    case "list":
      return { kind };
    case "sessions":
      return { kind };
    case "fork": {
      const session = stripped[0];
      const entry = stripped[1];
      if (!session || !entry) {
        args.errors.push("oni fork: expected <session> <entry>");
      }
      return { kind, session: session ?? "", entry: entry ?? "" };
    }
    case "config":
      return { kind };
  }
}

/** Exposed for documentation/help generation. */
export function listFlagNames(): string[] {
  const out: string[] = [];
  for (const f of FLAGS) {
    out.push(`--${f.long}`);
    if (f.alias) out.push(`-${f.alias}`);
  }
  return out;
}
