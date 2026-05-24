#!/usr/bin/env node

import { promises as fs } from "node:fs";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";

const repoRoot = process.env.CRUCIBLE_REPO_ROOT;
const workspace = process.env.CRUCIBLE_WORKSPACE ?? process.cwd();
const artifactDir = process.env.CRUCIBLE_ARTIFACT_DIR ?? path.join(workspace, ".crucible-artifacts");

const oldReadmeBlock = `Supported platforms: Windows and macOS.

## Usage

Run \`orchard watch\` to sync files continuously.`;
const newReadmeBlock = `Supported platforms: Windows, macOS, and Linux.

## Usage

Run \`orchard sync --watch\` to sync files continuously.

For support, email support@orchard.local.`;

function requireEnv(name, value) {
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`${name} is required`);
  }
  return value;
}

function assertToolSucceeded(events, name, expectedCount) {
  const toolEnds = events.filter((event) => event.type === "tool_end" && event.name === name);
  if (toolEnds.length !== expectedCount) {
    throw new Error(`Expected ${expectedCount} ${name} tool_end events, saw ${toolEnds.length}.`);
  }
  for (const event of toolEnds) {
    if (event.is_error) {
      throw new Error(`${name} failed: ${event.result}`);
    }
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
        id: "read-facts",
        name: "read_file",
        args: { path: "FACTS.md" },
      },
      { type: "stop", reason: "tool_use" },
    ],
    [
      {
        type: "tool_call",
        id: "read-readme",
        name: "read_file",
        args: { path: "README.md" },
      },
      { type: "stop", reason: "tool_use" },
    ],
    [
      {
        type: "tool_call",
        id: "edit-readme",
        name: "edit_file",
        args: {
          path: "README.md",
          edits: [{ old_text: oldReadmeBlock, new_text: newReadmeBlock }],
        },
      },
      { type: "stop", reason: "tool_use" },
    ],
    [
      { type: "text_delta", text: "Updated README facts from FACTS.md." },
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
      model: "mock/golden-docs-facts",
      thinking: "off",
      onWarning: () => {},
    });

    for await (const event of session.prompt(
      "Update README.md from FACTS.md. Keep FACTS.md, package metadata, and tests unchanged.",
    )) {
      events.push(event);
    }
  } finally {
    await session?.dispose();
    const jsonl = events.map((event) => JSON.stringify(event)).join("\n");
    await fs.writeFile(path.join(artifactDir, "oni-events.jsonl"), `${jsonl}\n`, "utf8");
  }

  assertToolSucceeded(events, "read_file", 2);
  assertToolSucceeded(events, "edit_file", 1);

  const finalReadme = await fs.readFile(path.join(workspace, "README.md"), "utf8");
  if (!finalReadme.includes(newReadmeBlock)) {
    throw new Error("Expected README fact update was not written.");
  }
  if (finalReadme.includes("Supported platforms: Windows and macOS.")) {
    throw new Error("Stale README platform text is still present.");
  }

  console.log(`scripted Oni docs facts scenario passed (${events.length} events)`);
  console.log(`events: ${path.join(artifactDir, "oni-events.jsonl")}`);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.stack ?? err.message : String(err));
  process.exitCode = 1;
});
