#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { main } from "./main.js";
import { checkVersionAndWarn } from "./version-check.js";

process.title = "oni";

// Kick off a non-blocking version check in parallel with main(). A real
// fetcher is not wired by default (Item #7 scope) — users that opt in can
// supply one via a future config hook. When the runtime eventually grows a
// default npm-registry fetcher, it goes here.
const HERE = dirname(fileURLToPath(import.meta.url));
function readCurrentVersion(): string {
  try {
    const raw = readFileSync(join(HERE, "..", "package.json"), "utf8");
    const parsed = JSON.parse(raw) as { version?: string };
    return parsed.version ?? "0.0.0";
  } catch {
    return "0.0.0";
  }
}
const versionCheck = checkVersionAndWarn({
  currentVersion: readCurrentVersion(),
  stderr: process.stderr,
}).catch(() => undefined);

main(process.argv.slice(2))
  .catch((err: unknown) => {
    const msg = err instanceof Error ? err.stack ?? err.message : String(err);
    process.stderr.write(`oni: fatal: ${msg}\n`);
    process.exit(2);
  })
  .finally(async () => {
    // Wait for the parallel version check to settle (bounded by its own
    // internal timeout). If main() was long-running the notice has already
    // printed; if short, we wait at most timeoutMs before exit.
    await versionCheck;
  });
