import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs, listFlagNames } from "./cli-args.js";
import { decideMode } from "./mode-dispatcher.js";
import { runSubcommand } from "./subcommands/index.js";
import { SessionStore } from "./session-store.js";
import { getConfig } from "./config.js";
import { BUILTIN_PROVIDERS, flattenRegistry } from "./providers.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const PKG_JSON_PATH = join(HERE, "..", "package.json");

function readPackageVersion(): string {
  const raw = readFileSync(PKG_JSON_PATH, "utf8");
  const parsed = JSON.parse(raw) as { version?: string };
  return parsed.version ?? "0.0.0";
}

function helpText(): string {
  const flags = listFlagNames();
  return `oni — @oni.bot/coding-agent

Usage:
  oni [options] [message]
  oni -p "prompt"                 one-shot print mode
  oni --mode rpc                  JSONL protocol over stdio
  oni <subcommand> [...]          install | remove | update | list | sessions | fork | config

Flags (see PRP §9 for full semantics):
${flags.map((f) => `  ${f}`).join("\n")}

@file                          positional — include file content in first message
`;
}

export type ExitCode = 0 | 1 | 2;

export type MainIO = {
  stdout: NodeJS.WriteStream | { write: (s: string) => void };
  stderr: NodeJS.WriteStream | { write: (s: string) => void };
  stdoutIsTTY: boolean;
};

function defaultIO(): MainIO {
  return {
    stdout: process.stdout,
    stderr: process.stderr,
    stdoutIsTTY: Boolean(process.stdout.isTTY),
  };
}

/**
 * Pure entry point — returns the intended exit code instead of calling
 * process.exit, so tests can drive it directly.
 */
export async function run(argv: string[], io: MainIO = defaultIO()): Promise<ExitCode> {
  const args = parseArgs(argv);

  // Emit any deferred-flag warnings to stderr immediately.
  for (const w of args.warnings) {
    io.stderr.write(`oni: warning: ${w}\n`);
  }

  if (args.version) {
    io.stdout.write(readPackageVersion() + "\n");
    return 0;
  }

  if (args.help) {
    io.stdout.write(helpText());
    return 0;
  }

  if (args.errors.length > 0) {
    for (const e of args.errors) io.stderr.write(`oni: ${e}\n`);
    return 1;
  }

  // Subcommand dispatch.
  if (args.subcommand) {
    const cfg = getConfig();
    const configRoot = cfg.configRoot;
    const store = new SessionStore(join(configRoot, "sessions.db"));
    try {
      const result = await runSubcommand(args.subcommand, {
        cwd: process.cwd(),
        configRoot,
        sessionStore: store,
      });
      if (result.output) io.stdout.write(result.output);
      if (result.error) io.stderr.write(result.error);
      return result.exitCode;
    } finally {
      store.close();
    }
  }

  // --list-models listing (G11 registry).
  if (args.listModels) {
    const records = flattenRegistry(BUILTIN_PROVIDERS);
    const pattern = args.listModelsPattern;
    const matches = pattern
      ? records.filter(
          (r) =>
            r.id.toLowerCase().includes(pattern.toLowerCase()) ||
            r.provider.toLowerCase().includes(pattern.toLowerCase()),
        )
      : records;
    for (const r of matches) {
      io.stdout.write(`${r.provider}/${r.id}${r.isAlias ? " (alias)" : ""}\n`);
    }
    return 0;
  }

  // --resume / --session <prefix>: resolve the session without opening a full graph —
  // this is the cheapest signal that the flag works end-to-end.
  if (args.continueSession || args.session) {
    const cfg = getConfig();
    const store = new SessionStore(join(cfg.configRoot, "sessions.db"));
    try {
      let target;
      if (args.session) {
        const all = store.list();
        target = all.find((s) => s.id.startsWith(args.session ?? ""));
        if (!target) {
          io.stderr.write(`oni: no session matching prefix "${args.session}"\n`);
          return 1;
        }
      } else {
        const all = store.list();
        target = all[0];
        if (!target) {
          io.stderr.write("oni: no sessions to resume\n");
          return 1;
        }
      }
      io.stderr.write(
        `oni: resuming ${target.id.slice(0, 8)} (${target.name}); interactive / print execution is tracked in G12a — running a real turn requires a live provider driver\n`,
      );
      return 2;
    } finally {
      store.close();
    }
  }

  // No args → interactive would start, but that's G22.
  if (argv.length === 0) {
    io.stdout.write(helpText());
    return 0;
  }

  const decision = decideMode({ args, stdoutIsTTY: io.stdoutIsTTY });
  io.stderr.write(
    `oni: mode "${decision.mode}"${decision.printFormat ? `/${decision.printFormat}` : ""} is not yet implemented (tracked in IMPLEMENTATION_PLAN.md)\n`,
  );
  return 2;
}

/**
 * Thin wrapper that preserves the original process.exit semantics expected by
 * the `oni` bin.
 */
export async function main(argv: string[]): Promise<void> {
  const code = await run(argv);
  if (code !== 0) process.exit(code);
}
