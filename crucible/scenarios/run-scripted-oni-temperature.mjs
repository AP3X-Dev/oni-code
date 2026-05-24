#!/usr/bin/env node

import { promises as fs } from "node:fs";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";

const repoRoot = process.env.CRUCIBLE_REPO_ROOT;
const workspace = process.env.CRUCIBLE_WORKSPACE ?? process.cwd();
const artifactDir = process.env.CRUCIBLE_ARTIFACT_DIR ?? path.join(workspace, ".crucible-artifacts");

const oldConvertBlock = `if (normalized === "f" || normalized === "fahrenheit") return (value - 32) * 5 / 9;
  throw new RangeError(\`unsupported unit: \${unit}\`);`;
const newConvertBlock = `if (normalized === "f" || normalized === "fahrenheit") return (value - 32) * 5 / 9;
  if (normalized === "k" || normalized === "kelvin") return value - 273.15;
  throw new RangeError(\`unsupported unit: \${unit}\`);`;
const oldHelpBlock = `Usage:
  temperature --from c|f <value>

Options:
  --from <unit>  Input unit: c or f.`;
const newHelpBlock = `Usage:
  temperature --from c|f|k <value>

Options:
  --from <unit>  Input unit: c, f, or k.`;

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
        id: "read-convert",
        name: "read_file",
        args: { path: "src/convert.mjs" },
      },
      { type: "stop", reason: "tool_use" },
    ],
    [
      {
        type: "tool_call",
        id: "read-cli",
        name: "read_file",
        args: { path: "src/cli.mjs" },
      },
      { type: "stop", reason: "tool_use" },
    ],
    [
      {
        type: "tool_call",
        id: "edit-convert",
        name: "edit_file",
        args: {
          path: "src/convert.mjs",
          edits: [{ old_text: oldConvertBlock, new_text: newConvertBlock }],
        },
      },
      { type: "stop", reason: "tool_use" },
    ],
    [
      {
        type: "tool_call",
        id: "edit-cli",
        name: "edit_file",
        args: {
          path: "src/cli.mjs",
          edits: [{ old_text: oldHelpBlock, new_text: newHelpBlock }],
        },
      },
      { type: "stop", reason: "tool_use" },
    ],
    [
      { type: "text_delta", text: "Added Kelvin conversion and updated CLI help." },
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
      model: "mock/golden-temperature-cli",
      thinking: "off",
      onWarning: () => {},
    });

    for await (const event of session.prompt(
      "Add Kelvin input support to the temperature CLI and update the help text. Keep README, package metadata, and tests unchanged.",
    )) {
      events.push(event);
    }
  } finally {
    await session?.dispose();
    const jsonl = events.map((event) => JSON.stringify(event)).join("\n");
    await fs.writeFile(path.join(artifactDir, "oni-events.jsonl"), `${jsonl}\n`, "utf8");
  }

  assertToolSucceeded(events, "read_file", 2);
  assertToolSucceeded(events, "edit_file", 2);

  const finalConvert = await fs.readFile(path.join(workspace, "src", "convert.mjs"), "utf8");
  const finalCli = await fs.readFile(path.join(workspace, "src", "cli.mjs"), "utf8");
  if (!finalConvert.includes(newConvertBlock)) {
    throw new Error("Expected Kelvin conversion was not written.");
  }
  if (!finalCli.includes(newHelpBlock)) {
    throw new Error("Expected CLI help update was not written.");
  }

  console.log(`scripted Oni temperature scenario passed (${events.length} events)`);
  console.log(`events: ${path.join(artifactDir, "oni-events.jsonl")}`);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.stack ?? err.message : String(err));
  process.exitCode = 1;
});
