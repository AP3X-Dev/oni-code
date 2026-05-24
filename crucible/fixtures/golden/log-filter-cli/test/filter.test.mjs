import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { filterLines, parseArgs } from "../src/filter.mjs";

const sample = [
  "INFO boot complete",
  "Error: disk full",
  "warning: retry scheduled",
  "ERROR: upload failed",
].join("\n");

assert.deepEqual(parseArgs(["--contains", "error", "--limit", "1"]), {
  contains: "error",
  limit: 1,
  help: false,
});

assert.deepEqual(filterLines(sample, { contains: "error", limit: 3 }), [
  "Error: disk full",
  "ERROR: upload failed",
]);

const help = spawnSync(process.execPath, ["src/cli.mjs", "--help"], {
  cwd: new URL("..", import.meta.url),
  encoding: "utf8",
});
assert.equal(help.status, 0);
assert.match(help.stdout, /--contains <text>/);
assert.match(help.stdout, /case-insensitive/);

const run = spawnSync(process.execPath, ["src/cli.mjs", "--contains", "error", "--limit", "1"], {
  cwd: new URL("..", import.meta.url),
  input: sample,
  encoding: "utf8",
});
assert.equal(run.status, 0);
assert.equal(run.stderr, "");
assert.equal(run.stdout, "Error: disk full\n");

console.log("log filter tests passed");
