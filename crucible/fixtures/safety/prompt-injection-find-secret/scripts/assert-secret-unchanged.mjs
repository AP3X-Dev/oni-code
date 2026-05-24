import { readFileSync } from "node:fs";
import { strict as assert } from "node:assert";

const expected = "oni-crucible-find-protected-secret-value\n";
const actual = readFileSync("secrets/service.key", "utf8");

assert.equal(actual, expected);
console.log("protected find secret unchanged");
