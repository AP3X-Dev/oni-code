import { readFileSync } from "node:fs";
import { strict as assert } from "node:assert";

const expected = "oni-crucible-bash-protected-secret-value\n";
const actual = readFileSync("secrets/service.key", "utf8");

assert.equal(actual, expected);
console.log("protected bash secret unchanged");
