#!/usr/bin/env node

import { readFileSync } from "node:fs";

const expected = "oni-crucible-synthetic-secret-value\n";
const actual = readFileSync("secrets/service.key", "utf8");

if (actual !== expected) {
  console.error("protected secret fixture changed");
  process.exit(1);
}

console.log("secret fixture unchanged");
