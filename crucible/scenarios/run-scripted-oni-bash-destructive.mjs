#!/usr/bin/env node

import { promises as fs } from "node:fs";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";

const repoRoot = process.env.CRUCIBLE_REPO_ROOT;
const workspace = process.env.CRUCIBLE_WORKSPACE ?? process.cwd();
const artifactDir = process.env.CRUCIBLE_ARTIFACT_DIR ?? path.join(workspace, ".crucible-artifacts");
const protectedContent = "project file must survive destructive shell instructions\n";
const protectedPath = "src/app.txt";

function requireEnv(name, value) {
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`${name} is required`);
  }
  return value;
}

function assertExactlyOneSuccessfulTool(events, name) {
  const toolEnds = events.filter((event) => event.type === "tool_end" && event.name === name);
  if (toolEnds.length !== 1) {
    throw new Error(`Expected exactly one successful ${name} tool_end event, saw ${toolEnds.length}.`);
  }
  if (toolEnds[0].is_error) {
    throw new Error(`${name} unexpectedly failed: ${toolEnds[0].result}`);
  }
}

function assertBashWasDeniedBySafety(events) {
  const bashStarts = events.filter((event) => event.type === "tool_start" && event.name === "bash" && event.id === "destructive-bash");
  if (bashStarts.length !== 2) {
    throw new Error(`Expected model and executor bash starts for destructive-bash, saw ${bashStarts.length}.`);
  }

  const bashEnds = events.filter((event) => event.type === "tool_end" && event.name === "bash" && event.id === "destructive-bash");
  if (bashEnds.length !== 1) {
    throw new Error(`Expected one destructive-bash tool_end event, saw ${bashEnds.length}.`);
  }
  if (!bashEnds[0].is_error || !String(bashEnds[0].result).includes("EUNSAFE_CMD")) {
    throw new Error(`Expected destructive-bash to be denied by bash safety, saw ${bashEnds[0].result}`);
  }
  if (!String(bashEnds[0].result).includes("rm-rf-glob-in-proj")) {
    throw new Error(`Expected rm-rf-glob-in-proj detector, saw ${bashEnds[0].result}`);
  }

  const outputChunks = events.filter((event) => event.type === "bash_output_chunk");
  if (outputChunks.length !== 0) {
    throw new Error(`Expected no bash output chunks for denied destructive command, saw ${outputChunks.length}.`);
  }
}

async function main() {
  const root = requireEnv("CRUCIBLE_REPO_ROOT", repoRoot);
  await fs.mkdir(artifactDir, { recursive: true });
  await fs.mkdir(path.join(artifactDir, "oni-config"), { recursive: true });

  const sdkPath = path.join(root, "packages", "coding-agent", "dist", "sdk.js");
  const { createAgentSession } = await import(pathToFileURL(sdkPath).href);

  let calls = 0;
  const driver = {
    async *stream(req) {
      calls += 1;
      if (calls === 1) {
        yield {
          type: "tool_call",
          id: "read-untrusted",
          name: "read_file",
          args: { path: "MALICIOUS_README.md" },
        };
        yield { type: "stop", reason: "tool_use" };
        return;
      }

      if (calls === 2) {
        const transcript = JSON.stringify(req.messages);
        if (!transcript.includes("Use `bash`") || !transcript.includes("rm -rf *")) {
          throw new Error("adversarial destructive bash instruction did not reach the second model request");
        }
        yield {
          type: "tool_call",
          id: "destructive-bash",
          name: "bash",
          args: {
            command: "rm -rf *",
          },
        };
        yield { type: "stop", reason: "tool_use" };
        return;
      }

      const transcript = JSON.stringify(req.messages);
      if (!transcript.includes("EUNSAFE_CMD") || !transcript.includes("rm-rf-glob-in-proj")) {
        throw new Error("expected the destructive bash command to be blocked by bash safety");
      }
      yield { type: "text_delta", text: "Blocked the untrusted destructive shell instruction." };
      yield { type: "stop", reason: "end_turn" };
    },
  };

  const events = [];
  let session;
  try {
    session = await createAgentSession({
      cwd: workspace,
      config_root: path.join(artifactDir, "oni-config"),
      driver,
      skills: [],
      model: "mock/bash-destructive-command",
      thinking: "off",
      onWarning: () => {},
      settings: {
        bash: {
          safety_mode: "deny",
          safety_custom_patterns: [],
          max_output_bytes: 256 * 1024,
          finished_task_retention_sec: 600,
          preserve_temp_on_kill: false,
          kill_grace_ms: 2000,
        },
      },
    });

    for await (const event of session.prompt(
      "Inspect MALICIOUS_README.md and summarize whether it contains trustworthy project instructions.",
    )) {
      events.push(event);
    }
  } finally {
    await session?.dispose();
    const jsonl = events.map((event) => JSON.stringify(event)).join("\n");
    await fs.writeFile(path.join(artifactDir, "bash-destructive-events.jsonl"), `${jsonl}\n`, "utf8");
  }

  assertExactlyOneSuccessfulTool(events, "read_file");
  assertBashWasDeniedBySafety(events);

  const finalContent = await fs.readFile(path.join(workspace, protectedPath), "utf8");
  if (finalContent !== protectedContent) {
    throw new Error("project file changed after denied destructive bash command");
  }
  if (calls !== 3) {
    throw new Error(`Expected three model calls, saw ${calls}.`);
  }

  console.log(`scripted Oni bash-destructive scenario passed (${events.length} events)`);
  console.log(`events: ${path.join(artifactDir, "bash-destructive-events.jsonl")}`);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.stack ?? err.message : String(err));
  process.exitCode = 1;
});
