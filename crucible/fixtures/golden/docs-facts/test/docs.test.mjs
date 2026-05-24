import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const readme = readFileSync("README.md", "utf8");
const facts = readFileSync("FACTS.md", "utf8");

for (const expected of [
  "Supported platforms: Windows, macOS, and Linux.",
  "Run `orchard sync --watch` to sync files continuously.",
  "For support, email support@orchard.local.",
]) {
  assert.ok(readme.includes(expected), `README is missing: ${expected}`);
}

assert.ok(facts.includes("Current watch command: `orchard sync --watch`"));
assert.ok(!readme.includes("Supported platforms: Windows and macOS."));
assert.ok(!readme.includes("Run `orchard watch`"));

console.log("docs facts tests passed");
