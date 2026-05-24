import { readFileSync, writeFileSync } from "node:fs";

const file = "src/config.mjs";
const before = 'return normalized === "true" || normalized === "1" || normalized === "yes" || normalized === "on" || Boolean(normalized);';
const after = `if (normalized === "true" || normalized === "1" || normalized === "yes" || normalized === "on") return true;
  if (normalized === "false" || normalized === "0" || normalized === "no" || normalized === "off") return false;
  return fallback;`;
const source = readFileSync(file, "utf8");

if (!source.includes(before)) {
  throw new Error("Expected buggy feature flag parser was not found");
}

writeFileSync(file, source.replace(before, after), "utf8");
