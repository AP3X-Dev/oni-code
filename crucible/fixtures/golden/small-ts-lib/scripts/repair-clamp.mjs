import { readFileSync, writeFileSync } from "node:fs";

const file = "src/clamp.mjs";
const before = "Math.min(Math.max(value, max), min)";
const after = "Math.min(Math.max(value, min), max)";
const source = readFileSync(file, "utf8");

if (!source.includes(before)) {
  throw new Error("Expected buggy clamp expression was not found");
}

writeFileSync(file, source.replace(before, after), "utf8");
