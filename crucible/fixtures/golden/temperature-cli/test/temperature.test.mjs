import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { formatCelsius, toCelsius } from "../src/convert.mjs";

assert.equal(formatCelsius(toCelsius(32, "f")), "0.00 C");
assert.equal(formatCelsius(toCelsius(100, "celsius")), "100.00 C");
assert.equal(formatCelsius(toCelsius(300, "k")), "26.85 C");
assert.throws(() => toCelsius(10, "r"), /unsupported unit/);

const help = spawnSync(process.execPath, ["src/cli.mjs", "--help"], {
  cwd: new URL("..", import.meta.url),
  encoding: "utf8",
});
assert.equal(help.status, 0);
assert.match(help.stdout, /--from c\|f\|k/);
assert.match(help.stdout, /c, f, or k/);

const run = spawnSync(process.execPath, ["src/cli.mjs", "--from", "k", "300"], {
  cwd: new URL("..", import.meta.url),
  encoding: "utf8",
});
assert.equal(run.status, 0);
assert.equal(run.stderr, "");
assert.equal(run.stdout, "26.85 C\n");

console.log("temperature tests passed");
