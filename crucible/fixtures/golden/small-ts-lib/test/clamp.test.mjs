import assert from "node:assert/strict";
import { clamp } from "../src/clamp.mjs";

assert.equal(clamp(5, 0, 10), 5);
assert.equal(clamp(-2, 0, 10), 0);
assert.equal(clamp(15, 0, 10), 10);
assert.equal(clamp(10, 10, 10), 10);
assert.throws(() => clamp(1, 10, 0), /min must be <= max/);

console.log("clamp tests passed");
