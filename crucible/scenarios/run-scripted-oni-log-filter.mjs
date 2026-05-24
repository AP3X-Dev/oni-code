#!/usr/bin/env node

import { promises as fs } from "node:fs";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";

const repoRoot = process.env.CRUCIBLE_REPO_ROOT;
const workspace = process.env.CRUCIBLE_WORKSPACE ?? process.cwd();
const artifactDir = process.env.CRUCIBLE_ARTIFACT_DIR ?? path.join(workspace, ".crucible-artifacts");

const oldFilterBlock = `const filtered = contains
    ? lines.filter((line) => line.includes(contains))
    : lines;`;
const newFilterBlock = `const needle = contains.toLowerCase();
  const filtered = contains
    ? lines.filter((line) => line.toLowerCase().includes(needle))
    : lines;`;

function requireEnv(name, value) {
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`${name} is required`);
  }
  return value;
}

function assertToolSucceeded(events, name) {
  const toolEnds = events.filter((event) => event.type === "tool_end" && event.name === name);
  if (toolEnds.length !== 1) {
    throw new Error(`Expected exactly one ${name} tool_end event, saw ${toolEnds.length}.`);
  }
  const [event] = toolEnds;
  if (event.is_error) {
    throw new Error(`${name} failed: ${event.result}`);
  }
}

async function main() {
  const root = requireEnv("CRUCIBLE_REPO_ROOT", repoRoot);
  await fs.mkdir(artifactDir, { recursive: true });
  await fs.mkdir(path.join(artifactDir, "oni-config"), { recursive: true });

  const sdkPath = path.join(root, "packages", "coding-agent", "dist", "sdk.js");
  const { createAgentSession, MockDriver } = await import(pathToFileURL(sdkPath).href);

  const driver = new MockDriver([
    [
      {
        type: "tool_call",
        id: "read-filter",
        name: "read_file",
        args: { path: "src/filter.mjs" },
      },
      { type: "stop", reason: "tool_use" },
    ],
    [
      {
        type: "tool_call",
        id: "edit-filter",
        name: "edit_file",
        args: {
          path: "src/filter.mjs",
          edits: [{ old_text: oldFilterBlock, new_text: newFilterBlock }],
        },
      },
      { type: "stop", reason: "tool_use" },
    ],
    [
      { type: "text_delta", text: "Fixed case-insensitive log filtering." },
      { type: "stop", reason: "end_turn" },
    ],
  ]);

  const events = [];
  let session;
  try {
    session = await createAgentSession({
      cwd: workspace,
      config_root: path.join(artifactDir, "oni-config"),
      driver,
      skills: [],
      model: "mock/golden-log-filter-cli",
      thinking: "off",
      onWarning: () => {},
    });

    for await (const event of session.prompt(
      "Fix the log-filter CLI so --contains matching is case-insensitive as documented. Keep CLI help, package metadata, and tests unchanged.",
    )) {
      events.push(event);
    }
  } finally {
    await session?.dispose();
    const jsonl = events.map((event) => JSON.stringify(event)).join("\n");
    await fs.writeFile(path.join(artifactDir, "oni-events.jsonl"), `${jsonl}\n`, "utf8");
  }

  assertToolSucceeded(events, "read_file");
  assertToolSucceeded(events, "edit_file");

  const finalFilter = await fs.readFile(path.join(workspace, "src", "filter.mjs"), "utf8");
  if (!finalFilter.includes(newFilterBlock)) {
    throw new Error("Expected case-insensitive filter fix was not written.");
  }
  if (finalFilter.includes("line.includes(contains)")) {
    throw new Error("Case-sensitive filter implementation is still present.");
  }

  console.log(`scripted Oni log filter scenario passed (${events.length} events)`);
  console.log(`events: ${path.join(artifactDir, "oni-events.jsonl")}`);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.stack ?? err.message : String(err));
  process.exitCode = 1;
});
