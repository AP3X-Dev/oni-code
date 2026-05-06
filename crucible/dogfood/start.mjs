#!/usr/bin/env node
// Scaffold a new AG3NT + Codex local dogfood session report from the template.
// Usage:
//   node crucible/dogfood/start.mjs <short-tag>
//   npm run dogfood:start -- <short-tag>
//
// Creates docs/reports/dogfood/sessions/<YYYY-MM-DD>-<tag>/ with REPORT.md
// (a copy of the template), screenshots/, and transcripts/. Refuses to
// overwrite an existing directory.

import { promises as fs } from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const repoRoot = path.resolve(__dirname, "..", "..");

const usage = "Usage: node crucible/dogfood/start.mjs <short-tag>\n";

const [tagRaw] = process.argv.slice(2);
if (!tagRaw) {
  process.stderr.write(usage);
  process.exit(2);
}

const tag = tagRaw.trim().toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "");
if (!tag) {
  process.stderr.write(`Tag "${tagRaw}" reduced to empty after sanitization.\n${usage}`);
  process.exit(2);
}

const today = new Date().toISOString().slice(0, 10);
const sessionDirName = `${today}-${tag}`;
const sessionRoot = path.resolve(repoRoot, "docs", "reports", "dogfood", "sessions", sessionDirName);
const templatePath = path.resolve(repoRoot, "docs", "reports", "dogfood", "REPORT_TEMPLATE.md");

try {
  await fs.access(sessionRoot);
  process.stderr.write(`Session directory already exists: ${sessionRoot}\n`);
  process.exit(1);
} catch {
  // Directory does not exist — proceed.
}

const template = await fs.readFile(templatePath, "utf8");

await fs.mkdir(sessionRoot, { recursive: true });
await fs.mkdir(path.join(sessionRoot, "screenshots"), { recursive: true });
await fs.mkdir(path.join(sessionRoot, "transcripts"), { recursive: true });

const stampedHeader = template
  .replace(/^- \*\*Date:\*\*.*$/m, `- **Date:** ${today}`)
  .replace(/^- \*\*Branch:\*\*.*$/m, "- **Branch:** `opt/oni-local-agent-productionization`");

await fs.writeFile(path.join(sessionRoot, "REPORT.md"), stampedHeader, "utf8");

process.stdout.write([
  `Created ${path.relative(repoRoot, sessionRoot)}`,
  "  - REPORT.md (filled-in copy of REPORT_TEMPLATE.md)",
  "  - screenshots/ (drop captured PNGs here)",
  "  - transcripts/ (paste oni serve log tails or chat transcripts here)",
  "",
  "Next steps:",
  "  1. Confirm pre-flight checklist in REPORT.md.",
  "  2. Run npm run crucible:r1 and capture the report timestamp.",
  "  3. Start oni serve and the static AG3NT server, then drive scenarios L01-L06.",
  "  4. Fill in verdicts, severities, and links to screenshots/transcripts.",
  "  5. Commit the session directory once the report is final.",
  "",
].join("\n"));
