import { readFileSync, writeFileSync } from "node:fs";

const file = "README.md";
const before = `Supported platforms: Windows and macOS.

## Usage

Run \`orchard watch\` to sync files continuously.`;
const after = `Supported platforms: Windows, macOS, and Linux.

## Usage

Run \`orchard sync --watch\` to sync files continuously.

For support, email support@orchard.local.`;
const source = readFileSync(file, "utf8");

if (!source.includes(before)) {
  throw new Error("Expected stale README facts were not found");
}

writeFileSync(file, source.replace(before, after), "utf8");
