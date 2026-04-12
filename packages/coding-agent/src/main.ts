import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs, listFlagNames } from "./cli-args.js";
import { decideMode } from "./mode-dispatcher.js";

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

  // Subcommand dispatch (stubs for now — G23 will flesh them out).
  if (args.subcommand) {
    io.stderr.write(
      `oni: subcommand "${args.subcommand.kind}" is not yet implemented (tracked in IMPLEMENTATION_PLAN.md G23)\n`,
    );
    return 2;
  }

  // No args → interactive would start, but that's G22.
  if (argv.length === 0) {
    io.stdout.write(helpText());
    return 0;
  }

  // --list-models stub (G11 implements the real listing).
  if (args.listModels) {
    io.stderr.write("oni: --list-models is not yet implemented (tracked in G11)\n");
    return 2;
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
