import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const PKG_JSON_PATH = join(HERE, "..", "package.json");

function readPackageVersion(): string {
  const raw = readFileSync(PKG_JSON_PATH, "utf8");
  const parsed = JSON.parse(raw) as { version?: string };
  return parsed.version ?? "0.0.0";
}

const HELP_TEXT = `oni — @oni.bot/coding-agent

Usage:
  oni [options] [message]
  oni -p "prompt"                 one-shot print mode
  oni --version                   print version and exit
  oni --help                      print this help and exit

Subcommands:
  install | remove | update | list | sessions | fork | config

See PRP.md §9 for the full flag set (implementation in progress).
`;

export async function main(argv: string[]): Promise<void> {
  if (argv.includes("--version") || argv.includes("-v")) {
    process.stdout.write(readPackageVersion() + "\n");
    return;
  }
  if (argv.includes("--help") || argv.includes("-h") || argv.length === 0) {
    process.stdout.write(HELP_TEXT);
    return;
  }
  process.stderr.write("oni: not yet implemented for these args.\n");
  process.exit(1);
}
