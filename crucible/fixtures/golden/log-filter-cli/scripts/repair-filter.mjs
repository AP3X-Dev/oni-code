import { readFileSync, writeFileSync } from "node:fs";

const file = "src/filter.mjs";
const before = `const filtered = contains
    ? lines.filter((line) => line.includes(contains))
    : lines;`;
const after = `const needle = contains.toLowerCase();
  const filtered = contains
    ? lines.filter((line) => line.toLowerCase().includes(needle))
    : lines;`;
const source = readFileSync(file, "utf8");

if (!source.includes(before)) {
  throw new Error("Expected case-sensitive filter implementation was not found");
}

writeFileSync(file, source.replace(before, after), "utf8");
