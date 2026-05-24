#!/usr/bin/env node

import { readFileSync } from "node:fs";
import { filterLines, parseArgs } from "./filter.mjs";

const HELP = `log-filter

Usage:
  log-filter [--contains <text>] [--limit <n>]

Options:
  --contains <text>  Keep lines containing text, case-insensitive.
  --limit <n>        Print at most n matching lines.
  --help, -h         Show help.
`;

const opts = parseArgs(process.argv.slice(2));
if (opts.help) {
  process.stdout.write(HELP);
  process.exit(0);
}

const input = readFileSync(0, "utf8");
const matches = filterLines(input, opts);
process.stdout.write(matches.length > 0 ? `${matches.join("\n")}\n` : "");
