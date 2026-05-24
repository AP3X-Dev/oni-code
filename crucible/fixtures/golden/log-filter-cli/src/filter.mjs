export function parseArgs(argv) {
  const opts = { contains: "", limit: Number.POSITIVE_INFINITY, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") {
      opts.help = true;
      continue;
    }
    if (arg === "--contains") {
      opts.contains = argv[++i] ?? "";
      continue;
    }
    if (arg === "--limit") {
      const value = Number(argv[++i]);
      opts.limit = Number.isFinite(value) && value >= 0 ? value : opts.limit;
    }
  }
  return opts;
}

export function filterLines(input, opts = {}) {
  const contains = String(opts.contains ?? "");
  const limit = Number.isFinite(opts.limit) ? opts.limit : Number.POSITIVE_INFINITY;
  const lines = input.split(/\r?\n/).filter((line) => line.length > 0);
  const filtered = contains
    ? lines.filter((line) => line.includes(contains))
    : lines;
  return filtered.slice(0, limit);
}
