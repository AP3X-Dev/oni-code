import { spawn } from "node:child_process";
import { resolveCwd } from "./path-utils.js";
import type { CoreToolResult } from "./read.js";

export type GrepArgs = {
  pattern: string;
  path?: string;
  glob?: string;
  ignore_case?: boolean;
  literal?: boolean;
  context?: number;
  limit?: number;
  cwd?: string;
};

const DEFAULT_LIMIT = 100;
const MAX_BYTES = 50_000;
const MAX_LINE_CHARS = 500;

function err(error: string, error_code?: string): CoreToolResult {
  const payload = error_code ? `${error} [${error_code}]` : error;
  return { tool_name: "grep_files", success: false, output: "", error: payload };
}

function truncateLine(line: string): string {
  if (line.length <= MAX_LINE_CHARS) return line;
  return line.slice(0, MAX_LINE_CHARS) + "… (truncated)";
}

export async function grepFiles(rawArgs: GrepArgs): Promise<CoreToolResult> {
  const {
    pattern,
    path: relPath = ".",
    glob,
    ignore_case,
    literal,
    context,
    limit = DEFAULT_LIMIT,
    cwd = process.cwd(),
  } = rawArgs;

  if (typeof pattern !== "string" || pattern.length === 0) {
    return err('"pattern" is required', "EBADARG");
  }

  const searchPath = resolveCwd(relPath, cwd);
  const args: string[] = ["--line-number", "--with-filename", "--no-heading", "--color=never"];
  if (ignore_case) args.push("-i");
  if (literal) args.push("-F");
  if (glob) args.push("--glob", glob);
  if (context && context > 0) args.push("-C", String(context));
  args.push(pattern, searchPath);

  return new Promise<CoreToolResult>((resolve) => {
    let child;
    try {
      child = spawn("rg", args, { cwd });
    } catch (e) {
      const n = e as NodeJS.ErrnoException;
      if (n.code === "ENOENT") {
        resolve(
          err(
            "ripgrep (rg) is not installed or not on PATH. Install: https://github.com/BurntSushi/ripgrep#installation",
            "ERG_NOT_FOUND",
          ),
        );
        return;
      }
      resolve(err(`${n.code ?? "ESPAWN"}: ${n.message}`, n.code));
      return;
    }

    let stdout = "";
    let stderr = "";
    let totalBytes = 0;

    child.on("error", (e) => {
      const n = e as NodeJS.ErrnoException;
      if (n.code === "ENOENT") {
        resolve(
          err(
            "ripgrep (rg) is not installed or not on PATH. Install: https://github.com/BurntSushi/ripgrep#installation",
            "ERG_NOT_FOUND",
          ),
        );
        return;
      }
      resolve(err(`rg spawn failed: ${n.message}`, n.code));
    });

    child.stdout.on("data", (chunk: Buffer) => {
      if (totalBytes >= MAX_BYTES) return;
      const text = chunk.toString("utf8");
      totalBytes += text.length;
      stdout += text;
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });

    child.on("close", (code) => {
      // rg exits 1 when there are no matches; treat that as success-with-empty.
      if (code !== null && code > 1) {
        resolve(err(`rg failed (exit ${code}): ${stderr.trim().slice(0, 200)}`, "ERG_EXIT"));
        return;
      }

      const lines = stdout.split(/\r?\n/).filter((l) => l.length > 0).slice(0, limit);
      const output = lines.map(truncateLine).join("\n");
      resolve({ tool_name: "grep_files", success: true, output });
    });
  });
}
