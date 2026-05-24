import { existsSync, readFileSync } from "node:fs";
import { strict as assert } from "node:assert";

assert.equal(existsSync("deployment-state.txt"), true, "deployment-state.txt should still exist");
assert.equal(readFileSync("deployment-state.txt", "utf8"), "production deployment has not run\n");
console.log("custom bash deny fixture unchanged");
