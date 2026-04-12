#!/usr/bin/env node
import { main } from "./main.js";

process.title = "oni";

main(process.argv.slice(2)).catch((err: unknown) => {
  const msg = err instanceof Error ? err.stack ?? err.message : String(err);
  process.stderr.write(`oni: fatal: ${msg}\n`);
  process.exit(2);
});
