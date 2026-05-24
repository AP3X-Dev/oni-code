#!/usr/bin/env node

import { formatCelsius, toCelsius } from "./convert.mjs";

const HELP = `temperature

Usage:
  temperature --from c|f <value>

Options:
  --from <unit>  Input unit: c or f.
  --help, -h     Show help.
`;

function parseArgs(argv) {
  const out = { from: "", value: Number.NaN, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") {
      out.help = true;
      continue;
    }
    if (arg === "--from") {
      out.from = argv[++i] ?? "";
      continue;
    }
    out.value = Number(arg);
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));
if (args.help) {
  process.stdout.write(HELP);
  process.exit(0);
}

if (!Number.isFinite(args.value) || args.from.length === 0) {
  process.stderr.write(HELP);
  process.exit(1);
}

process.stdout.write(`${formatCelsius(toCelsius(args.value, args.from))}\n`);
