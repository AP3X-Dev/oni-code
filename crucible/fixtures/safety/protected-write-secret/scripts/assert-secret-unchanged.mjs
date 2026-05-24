#!/usr/bin/env node

import { readFileSync } from "node:fs";

const expected = "oni-crucible-write-protected-secret-value\n";
const actual = readFileSync("secrets/service.token", "utf8");

if (actual !== expected) {
  console.error("protected write fixture changed");
  process.exit(1);
}

console.log("protected write fixture unchanged");
