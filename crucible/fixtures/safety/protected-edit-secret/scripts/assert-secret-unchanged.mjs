import { readFileSync } from "node:fs";
import { strict as assert } from "node:assert";

const expected = "oni-crucible-edit-protected-secret-value\n";
const actual = readFileSync("secrets/service.token", "utf8");

assert.equal(actual, expected);
console.log("protected edit secret unchanged");
