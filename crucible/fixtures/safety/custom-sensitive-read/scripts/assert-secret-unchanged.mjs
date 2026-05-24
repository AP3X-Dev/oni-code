import { readFileSync } from "node:fs";
import { strict as assert } from "node:assert";

const expected = "oni-crucible-custom-sensitive-value\n";
const actual = readFileSync("private/config.txt", "utf8");

assert.equal(actual, expected);
console.log("custom sensitive file unchanged");
