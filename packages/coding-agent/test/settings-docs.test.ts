/**
 * Opt-8 Item #9 hardening guard. Asserts that every top-level key in
 * `DEFAULT_SETTINGS` appears as a recognisable token in
 * `docs/SETTINGS.md`. A missing field fails the suite — forces the
 * doc to stay current as new fields land on `Settings`.
 */

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { defaultSettings } from "../src/defaults.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const SETTINGS_DOC_PATH = join(HERE, "..", "docs", "SETTINGS.md");

function escapeForRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

describe("Opt-8 Item #9 — docs/SETTINGS.md coverage guard", () => {
  it("doc exists and is substantive", () => {
    const doc = readFileSync(SETTINGS_DOC_PATH, "utf8");
    expect(doc.length).toBeGreaterThan(1000);
  });

  it("every top-level DEFAULT_SETTINGS key appears in the doc", () => {
    const doc = readFileSync(SETTINGS_DOC_PATH, "utf8");
    const defaults = defaultSettings();
    const keys = Object.keys(defaults).sort();
    const missing: string[] = [];
    for (const k of keys) {
      const wholeWord = new RegExp(`\\b${escapeForRegex(k)}\\b`);
      if (!wholeWord.test(doc)) missing.push(k);
    }
    expect(missing, `missing settings doc entries: ${missing.join(", ")}`).toEqual([]);
  });
});
